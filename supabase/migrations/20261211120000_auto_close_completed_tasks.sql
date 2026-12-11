-- Completed tasks close by themselves after 5 days (owner, 2026-12-11): people who raise tasks were not closing them.
-- Called once a day by the Cloudflare worker work-cron-auto-close-tasks (cron-worker/jobs.txt).
-- While it runs, the transaction-local setting app.auto_closing = 'on':
--   * sends no WhatsApp or email (the in-app notification is still written);
--   * starts no new round of a repeating task. Only a person closing the task does that.

create or replace function public.dispatch_external_notification() returns trigger
language plpgsql security definer set search_path to 'public' as $function$
declare
  base_url text;
begin
  if current_setting('app.auto_closing', true) = 'on' then
    return new;
  end if;

  select value into base_url from public.app_settings where key = 'functions_base_url';

  if base_url is null or base_url = '' then
    raise warning 'dispatch_external_notification: app_settings.functions_base_url is unset; notification % not dispatched', new.id;
    return new;
  end if;

  perform net.http_post(
    url := base_url || '/send-notification',
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body := jsonb_build_object(
      'record', jsonb_build_object(
        'id', new.id::text,
        'user_id', new.user_id::text,
        'notification_type', new.notification_type,
        'title', new.title,
        'message', new.message,
        'task_id', new.task_id::text
      )
    )
  );

  return new;
end;
$function$;

drop trigger if exists trg_spawn_recurring_task_instance on public.tasks;
create trigger trg_spawn_recurring_task_instance
  after update of status on public.tasks
  for each row
  when (
    new.status = 'closed'
    and old.status is distinct from 'closed'
    and new.recurrence is not null
    and current_setting('app.auto_closing', true) is distinct from 'on'
  )
  execute function public.spawn_recurring_task_instance();

create or replace function public.auto_close_completed_tasks(
  p_older_than interval default interval '5 days',
  p_comment text default 'Closed automatically 5 days after completion.'
) returns integer
language plpgsql security definer set search_path to 'public' as $function$
declare
  v_closed integer;
begin
  perform set_config('app.auto_closing', 'on', true);

  with closed as (
    update public.tasks
       set status = 'closed', closure_reason = p_comment, closed_by = null
     where status = 'completed'
       and coalesce(completed_at, updated_at) <= now() - p_older_than
    returning id, org_id, assigned_by
  ), noted as (
    insert into public.task_comments (task_id, user_id, comment, comment_type, metadata, org_id)
    select id, assigned_by, p_comment, 'system', '{"auto_closed": true}'::jsonb, org_id from closed
  )
  select count(*) into v_closed from closed;

  perform set_config('app.auto_closing', 'off', true);
  return v_closed;
end;
$function$;

revoke all on function public.auto_close_completed_tasks(interval, text) from public, anon, authenticated;
grant execute on function public.auto_close_completed_tasks(interval, text) to service_role;
