-- Call recordings: every answered call records audio; only the last 3 unsaved are kept.
create table if not exists public.call_recordings (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  call_id uuid not null unique references public.calls(id) on delete cascade,
  filename text not null,
  bytes bigint not null default 0 check (bytes >= 0),
  seconds integer not null default 0 check (seconds >= 0),
  saved boolean not null default false,
  created_at timestamptz not null default now(),
  saved_at timestamptz,
  deleted_at timestamptz
);
create index if not exists call_recordings_user_idx on public.call_recordings(user_id, created_at desc);
alter table public.call_recordings enable row level security;
do $$
begin
  if exists(select 1 from pg_roles where rolname='anon') then
    execute 'revoke all privileges on public.call_recordings from anon';
  end if;
  if exists(select 1 from pg_roles where rolname='authenticated') then
    execute 'revoke all privileges on public.call_recordings from authenticated';
  end if;
end $$;
