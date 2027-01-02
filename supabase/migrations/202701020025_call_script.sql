alter table public.calls add column if not exists script_version_id uuid references public.script_versions(id) on delete set null;
create index if not exists calls_script_version on public.calls(script_version_id);
