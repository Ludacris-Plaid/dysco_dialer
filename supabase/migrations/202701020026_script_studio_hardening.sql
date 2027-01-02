alter table public.script_jobs add column if not exists charged boolean not null default true;
alter table public.script_jobs add column if not exists idempotency_key text;
create unique index if not exists script_jobs_user_idem on public.script_jobs(user_id, idempotency_key) where idempotency_key is not null;
alter table public.script_jobs add column if not exists raw_output text;
alter table public.script_versions add column if not exists history jsonb not null default '[]'::jsonb;
