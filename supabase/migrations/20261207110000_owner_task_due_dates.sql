-- Owner rule 2026-12-07, for tasks assigned to the owner (a@in-sync.co.in) ONLY.
-- Nobody else's tasks, forms or dates change.
--   * Saturday and Sunday are off: a due date never falls on them.
--   * Bug fix: due the same working day it reaches the owner (Monday if it arrives at the weekend).
--   * New feature: due 4 working days later.
--   * The rule always wins over a date the assigner picked.
-- WorkSync decides bug or feature from the title and description (edge function classify-owner-task).
-- Until it has decided, or if it cannot, the task is treated as a bug fix (same working day).

CREATE TABLE IF NOT EXISTS public.owner_task_due_rule (
  task_id    uuid PRIMARY KEY REFERENCES public.tasks(id) ON DELETE CASCADE,
  base_date  date NOT NULL,                        -- the day the task reached the owner (India time)
  kind       text CHECK (kind IN ('bug', 'feature')),
  decided_at timestamptz
);
ALTER TABLE public.owner_task_due_rule ENABLE ROW LEVEL SECURITY;   -- read and written only by the functions below
REVOKE ALL ON public.owner_task_due_rule FROM PUBLIC, anon, authenticated;

-- Working-day arithmetic: a weekend start moves to Monday, then n weekdays are added.
CREATE OR REPLACE FUNCTION public.owner_add_workdays(p_date date, p_days int)
RETURNS date LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE d date := p_date; n int := p_days;
BEGIN
  WHILE extract(isodow FROM d) >= 6 LOOP d := d + 1; END LOOP;
  WHILE n > 0 LOOP
    d := d + 1;
    IF extract(isodow FROM d) < 6 THEN n := n - 1; END IF;
  END LOOP;
  RETURN d;
END $$;

-- BEFORE: set the due date by the rule on every save of an owner task that touches the assignee or the date.
CREATE OR REPLACE FUNCTION public.owner_task_due_date()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  owner constant uuid := 'e71b9d99-b92e-4889-946b-6f2f5955a971';
  r public.owner_task_due_rule%ROWTYPE;
  base date;
BEGIN
  IF NEW.assigned_to IS DISTINCT FROM owner THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.assigned_to IS NOT DISTINCT FROM NEW.assigned_to
     AND OLD.due_date IS NOT DISTINCT FROM NEW.due_date THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.assigned_to IS NOT DISTINCT FROM NEW.assigned_to THEN
    SELECT * INTO r FROM public.owner_task_due_rule WHERE task_id = NEW.id;
  END IF;
  base := COALESCE(r.base_date, (now() AT TIME ZONE 'Asia/Kolkata')::date);
  NEW.due_date := public.owner_add_workdays(base, CASE WHEN r.kind = 'feature' THEN 4 ELSE 0 END);
  RETURN NEW;
END $$;

-- AFTER: when a task reaches the owner, record the day and ask WorkSync to decide bug or feature.
CREATE OR REPLACE FUNCTION public.owner_task_classify()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  owner constant uuid := 'e71b9d99-b92e-4889-946b-6f2f5955a971';
  base_url text;
BEGIN
  IF NEW.assigned_to IS DISTINCT FROM owner THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.assigned_to IS NOT DISTINCT FROM NEW.assigned_to THEN RETURN NEW; END IF;
  INSERT INTO public.owner_task_due_rule (task_id, base_date, kind, decided_at)
  VALUES (NEW.id, (now() AT TIME ZONE 'Asia/Kolkata')::date, NULL, NULL)
  ON CONFLICT (task_id) DO UPDATE SET base_date = EXCLUDED.base_date, kind = NULL, decided_at = NULL;
  BEGIN
    SELECT value INTO base_url FROM public.app_settings WHERE key = 'functions_base_url';
    IF base_url IS NOT NULL AND base_url <> '' THEN
      PERFORM net.http_post(
        url := base_url || '/classify-owner-task',
        headers := jsonb_build_object('Content-Type', 'application/json'),
        body := jsonb_build_object('task_id', NEW.id));
    END IF;
  EXCEPTION WHEN others THEN NULL;  -- deciding bug/feature must never stop a task being saved
  END;
  RETURN NEW;
END $$;

-- Called by classify-owner-task with WorkSync's decision; re-dates the task by the rule.
CREATE OR REPLACE FUNCTION public.apply_owner_task_kind(p_task_id uuid, p_kind text)
RETURNS date LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE d date;
BEGIN
  IF p_kind NOT IN ('bug', 'feature') THEN RAISE EXCEPTION 'kind must be bug or feature'; END IF;
  UPDATE public.owner_task_due_rule SET kind = p_kind, decided_at = now() WHERE task_id = p_task_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.tasks t
     SET due_date = public.owner_add_workdays(r.base_date, CASE WHEN p_kind = 'feature' THEN 4 ELSE 0 END)
    FROM public.owner_task_due_rule r
   WHERE r.task_id = p_task_id AND t.id = p_task_id
  RETURNING t.due_date INTO d;
  RETURN d;
END $$;

REVOKE ALL ON FUNCTION public.owner_task_due_date(), public.owner_task_classify(),
  public.apply_owner_task_kind(uuid, text), public.owner_add_workdays(date, int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_owner_task_kind(uuid, text) TO service_role;

DROP TRIGGER IF EXISTS trg_owner_task_due_date ON public.tasks;
CREATE TRIGGER trg_owner_task_due_date
  BEFORE INSERT OR UPDATE OF assigned_to, due_date ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.owner_task_due_date();

DROP TRIGGER IF EXISTS trg_owner_task_classify ON public.tasks;
CREATE TRIGGER trg_owner_task_classify
  AFTER INSERT OR UPDATE OF assigned_to ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.owner_task_classify();

-- Open owner tasks already in WorkSync: the day they arrived is their creation day (India time).
-- They are classified once the function is deployed (called after the release).
INSERT INTO public.owner_task_due_rule (task_id, base_date)
SELECT id, (created_at AT TIME ZONE 'Asia/Kolkata')::date
FROM public.tasks
WHERE assigned_to = 'e71b9d99-b92e-4889-946b-6f2f5955a971' AND status IN ('pending', 'in_progress')
ON CONFLICT (task_id) DO NOTHING;
