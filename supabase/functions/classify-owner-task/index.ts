// Decides whether a task assigned to the owner is a bug fix or a new feature, then sets its due date
// by the owner's rule (bug: same working day; feature: 4 working days; never Sat/Sun).
// Called by the database when a task reaches the owner. Touches no one else's tasks.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const OWNER = 'e71b9d99-b92e-4889-946b-6f2f5955a971';

const SYSTEM =
  'You sort software work requests. Reply with exactly one word: "bug" if the request is about something ' +
  'that is broken, wrong, missing data, an error, or not working as it should (including data fixes and access ' +
  'problems); "feature" if it asks for something new, a new screen, field, report, integration or a change in ' +
  'how something works.';

// Groq (same key and model the other apps use). Any failure means "bug": the stricter, same-working-day date.
async function decide(apiKey: string, title: string, description: string): Promise<'bug' | 'feature'> {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
      reasoning_effort: 'low',
      max_completion_tokens: 300,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `Title: ${title}\nDescription: ${description || '(none)'}` },
      ],
    }),
  });
  if (!res.ok) throw new Error(`classifier ${res.status}`);
  const data = await res.json();
  const word = String(data?.choices?.[0]?.message?.content ?? '').trim().toLowerCase();
  return word.startsWith('feature') ? 'feature' : 'bug';
}

Deno.serve(async (req) => {
  try {
    const { task_id } = await req.json();
    if (typeof task_id !== 'string') return new Response('task_id required', { status: 400 });
    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: task } = await db.from('tasks').select('id, task_name, description, assigned_to').eq('id', task_id).maybeSingle();
    if (!task || task.assigned_to !== OWNER) return new Response('not an owner task', { status: 200 });
    const key = Deno.env.get('GROQ_API_KEY');
    let kind: 'bug' | 'feature' = 'bug';
    if (key) {
      try { kind = await decide(key, task.task_name ?? '', task.description ?? ''); }
      catch (e) { console.error('classify-owner-task: classifier failed, treated as bug', e); }
    }
    const { data: due, error } = await db.rpc('apply_owner_task_kind', { p_task_id: task_id, p_kind: kind });
    if (error) throw error;
    return Response.json({ task_id, kind, due_date: due });
  } catch (e) {
    console.error('classify-owner-task', e);
    return new Response(String(e), { status: 500 });
  }
});
