import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

// Keeps a client's WorkSync people in step with GlobalCRM, so GlobalCRM's
// one-click WorkSync button signs them straight in (the same arrangement
// Redefine has with RMPL, see sync-rmpl-employees).
//
// GlobalCRM pushes the org's full people list here whenever someone is added,
// changed, made inactive or removed, and every 15 minutes as a safety net.
// Each run is a full reconcile. Phone numbers are not sent: these people get
// no WhatsApp alerts.

// Which organisations may be synced, by the key GlobalCRM sends.
const ORGS: Record<string, string> = {
  ajimos: '819f6346-30c4-46a9-95e5-5851554ba8cd',
};

interface Person {
  email: string;
  full_name: string | null;
  manager_email: string | null;
  active: boolean;
}

const EXIT_BAN = '876000h'; // ~100 years

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  const secret = Deno.env.get('CRM_PEOPLE_SECRET');
  if (!secret || req.headers.get('x-sync-secret') !== secret) return json({ error: 'Not allowed' }, 401);

  try {
    const { org: key, people } = (await req.json()) as { org: string; people: Person[] };
    const orgId = Object.hasOwn(ORGS, key) ? ORGS[key] : undefined;
    if (!orgId) return json({ error: 'Unknown organisation' }, 400);
    const list = (Array.isArray(people) ? people : []).filter((p) => p.email);
    const active = list.filter((p) => p.active);
    // An empty list is a fault at the other end, never "everyone has left".
    if (!active.length) return json({ error: 'No active people in the list' }, 400);

    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const created: string[] = [];
    const reactivated: string[] = [];
    const deactivated: string[] = [];
    const errors: { email: string; error: string }[] = [];

    const emails = list.map((p) => p.email.toLowerCase());
    const { data: known, error: e0 } = await admin.from('profiles').select('id, email, reports_to, is_active').in('email', emails);
    if (e0) throw e0;
    const profiles = new Map((known ?? []).map((p) => [p.email.toLowerCase() as string, p]));

    const { data: roles, error: e1 } = await admin.from('user_roles').select('user_id, is_active').eq('org_id', orgId);
    if (e1) throw e1;
    const roleActive = new Map((roles ?? []).map((r) => [r.user_id as string, !!r.is_active]));

    // ── 1. Accounts and membership for everyone active ────────────────
    for (const p of active) {
      const email = p.email.toLowerCase();
      let profile = profiles.get(email);

      if (!profile) {
        const { data, error } = await admin.auth.admin.createUser({
          email,
          password: crypto.randomUUID() + crypto.randomUUID(),
          email_confirm: true,
          user_metadata: { full_name: p.full_name ?? '' },
          app_metadata: { people_source: key },
        });
        const id = data?.user?.id;
        // Two pushes can overlap; the other run, or the next one, completes it.
        if (error || !id) { errors.push({ email, error: error?.message ?? 'createUser failed' }); continue; }
        const { error: pe } = await admin.from('profiles').upsert(
          { id, email, full_name: p.full_name || email, is_active: true, onboarding_completed: true, org_id: orgId },
          { onConflict: 'id' },
        );
        if (pe) {
          errors.push({ email, error: pe.message });
          await admin.auth.admin.deleteUser(id);
          continue;
        }
        profile = { id, email, reports_to: null, is_active: true };
        profiles.set(email, profile);
        created.push(email);
      }

      if (!roleActive.get(profile.id)) {
        // A new member gets the standard role; a returning one keeps theirs.
        const { error } = roleActive.has(profile.id)
          ? await admin.from('user_roles').update({ is_active: true }).eq('org_id', orgId).eq('user_id', profile.id)
          : await admin.from('user_roles').upsert(
              { org_id: orgId, user_id: profile.id, role: 'analyst', is_active: true },
              { onConflict: 'user_id,org_id' },
            );
        if (error) { errors.push({ email, error: error.message }); continue; }
        // Someone already working in another organisation stays there.
        await admin.from('profiles').update({ org_id: orgId }).eq('id', profile.id).is('org_id', null);
      }

      if (profile.is_active === false) {
        const { data: au } = await admin.auth.admin.getUserById(profile.id);
        // Lift only a block this sync put on.
        if (au?.user?.app_metadata?.people_source === key) {
          const { error: ue } = await admin.auth.admin.updateUserById(profile.id, { ban_duration: 'none' });
          if (ue) { errors.push({ email, error: ue.message }); continue; }
          await admin.from('profiles').update({ is_active: true }).eq('id', profile.id);
          reactivated.push(email);
        }
      }
    }

    // ── 2. Managers ───────────────────────────────────────────────────
    for (const p of active) {
      const profile = profiles.get(p.email.toLowerCase());
      const manager = p.manager_email ? profiles.get(p.manager_email.toLowerCase()) : null;
      if (!profile || !manager || manager.id === profile.id || profile.reports_to === manager.id) continue;
      const { error } = await admin.from('profiles').update({ reports_to: manager.id }).eq('id', profile.id);
      if (error) errors.push({ email: p.email, error: error.message });
    }

    // ── 3. Inactive or removed in GlobalCRM → no access here ──────────
    const activeIds = new Set(active.map((p) => profiles.get(p.email.toLowerCase())?.id));
    const inactiveIds = new Set(list.filter((p) => !p.active).map((p) => profiles.get(p.email.toLowerCase())?.id));
    for (const [userId, isActive] of roleActive) {
      if (!isActive || activeIds.has(userId)) continue;
      const { data: au } = await admin.auth.admin.getUserById(userId);
      const ours = au?.user?.app_metadata?.people_source === key;
      // Members added by hand (In-Sync's own account) are not GlobalCRM's to remove.
      if (!ours && !inactiveIds.has(userId)) continue;
      const email = au?.user?.email ?? userId;

      const { error } = await admin.from('user_roles').update({ is_active: false }).eq('org_id', orgId).eq('user_id', userId);
      if (error) { errors.push({ email, error: error.message }); continue; }
      if (ours) {
        const { count } = await admin.from('user_roles').select('user_id', { count: 'exact', head: true })
          .eq('user_id', userId).eq('is_active', true);
        if (!count) {
          const { error: pe } = await admin.from('profiles').update({ is_active: false }).eq('id', userId);
          const { error: be } = await admin.auth.admin.updateUserById(userId, { ban_duration: EXIT_BAN });
          if (pe || be) errors.push({ email, error: (pe ?? be)!.message });
        }
      }
      deactivated.push(email);
    }

    return json({ success: errors.length === 0, checked: active.length, created, reactivated, deactivated, errors });
  } catch (error) {
    console.error('sync-crm-people failed:', error);
    return json({ error: error instanceof Error ? error.message : 'Sync failed' }, 500);
  }
});
