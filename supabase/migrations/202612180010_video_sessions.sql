-- Cloud Android video-call sessions + per-tenant face models.
create table if not exists public.video_face_models (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete cascade,
  label text not null check (char_length(label) between 1 and 80),
  source_kind text not null default 'image' check (source_kind in ('image','video','camera')),
  ref text not null default '',
  enabled boolean not null default true,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now()
);
create index if not exists video_face_models_tenant_idx on public.video_face_models(tenant_id, created_at desc);

create table if not exists public.video_sessions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  app text not null default 'telegram' check (app in ('telegram','whatsapp','signal','meet','zoom','discord','browser','other')),
  state text not null default 'allocating' check (state in ('allocating','booting','pairing','ready','ending','ended','failed')),
  host text,
  slot text,
  stream_token text not null,
  face_model_id uuid references public.video_face_models(id) on delete set null,
  face_label text,
  paired_account text,
  max_seconds integer not null default 900 check (max_seconds between 60 and 21600),
  started_at timestamptz,
  last_heartbeat_at timestamptz,
  ended_at timestamptz,
  end_reason text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references public.memberships(tenant_id, user_id) on delete cascade
);
create unique index if not exists one_active_video_session_per_tenant on public.video_sessions(tenant_id)
  where state in ('allocating','booting','pairing','ready','ending');
create index if not exists video_sessions_tenant_idx on public.video_sessions(tenant_id, created_at desc);

alter table public.video_sessions enable row level security;
alter table public.video_face_models enable row level security;
do $$
begin
  if exists(select 1 from pg_roles where rolname='anon') then
    execute 'revoke all privileges on public.video_sessions, public.video_face_models from anon';
  end if;
  if exists(select 1 from pg_roles where rolname='authenticated') then
    execute 'revoke all privileges on public.video_sessions, public.video_face_models from authenticated';
  end if;
end $$;

-- platform default face model catalogue (shared labels only, no tenant data)
