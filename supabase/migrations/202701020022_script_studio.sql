-- Script Studio: paid 3-variant script generation, selection, editing and reader.
create table if not exists public.script_jobs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  context text not null,
  outcome text not null,
  details text not null default '',
  status text not null default 'queued' check (status in ('queued','generating','ready','failed')),
  model text not null default '',
  prompt_version text not null default 'script-studio-v1',
  cost_milli bigint not null default 250000 check (cost_milli > 0),
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists script_jobs_user_created on public.script_jobs(user_id, created_at desc);

create table if not exists public.script_versions (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.script_jobs(id) on delete cascade,
  variant integer not null check (variant between 1 and 3),
  title text not null default '',
  body text not null,
  selected boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(job_id, variant)
);
create index if not exists script_versions_job on public.script_versions(job_id);

alter table public.script_jobs enable row level security;
alter table public.script_versions enable row level security;
revoke all on public.script_jobs from anon, authenticated;
revoke all on public.script_versions from anon, authenticated;
