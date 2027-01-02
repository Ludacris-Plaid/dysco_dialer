alter table public.script_jobs add column if not exists pressure text not null default 'normal';
