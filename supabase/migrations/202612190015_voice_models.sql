-- Voice cloning models (RVC v2 / Seed-VC / lab) scoped per tenant or platform.
create table if not exists public.voice_models (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 80),
  engine text not null default 'rvc' check (engine in ('rvc','seedvc','lab','other')),
  ref text not null default '',
  enabled boolean not null default true,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now()
);
create index if not exists voice_models_tenant_idx on public.voice_models(tenant_id, created_at desc);
alter table public.voice_models enable row level security;
do $$
begin
  if exists(select 1 from pg_roles where rolname='anon') then execute 'revoke all privileges on public.voice_models from anon'; end if;
  if exists(select 1 from pg_roles where rolname='authenticated') then execute 'revoke all privileges on public.voice_models from authenticated'; end if;
end $$;

alter table public.video_sessions add column if not exists voice_model_id uuid references public.voice_models(id) on delete set null;
alter table public.video_sessions add column if not exists voice_model_label text;
