-- Admin user management, vouchers, order archive, runtime settings.
alter table public.users add column if not exists status text not null default 'active'
  check (status in ('active','suspended','banned','deleted'));
alter table public.users add column if not exists status_reason text;
alter table public.users add column if not exists deleted_at timestamptz;
alter table public.users add column if not exists updated_at timestamptz not null default now();

create table if not exists public.vouchers (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  amount_milli bigint not null check (amount_milli > 0),
  status text not null default 'available' check (status in ('available','redeemed','revoked','expired')),
  note text check (note is null or char_length(note) <= 200),
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  redeemed_by uuid references public.users(id),
  redeemed_tenant_id uuid references public.tenants(id),
  redeemed_at timestamptz,
  revoked_by uuid references public.users(id),
  revoked_at timestamptz
);
create index if not exists vouchers_status_created_idx on public.vouchers(status, created_at desc);

create table if not exists public.voucher_redemptions (
  id uuid primary key default gen_random_uuid(),
  voucher_id uuid not null unique references public.vouchers(id),
  tenant_id uuid not null references public.tenants(id),
  user_id uuid not null references public.users(id),
  idempotency_key text not null,
  amount_milli bigint not null check (amount_milli > 0),
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

alter table public.orders add column if not exists archived_at timestamptz;
alter table public.orders add column if not exists archived_by uuid references public.users(id);
create index if not exists orders_archived_idx on public.orders(archived_at) where archived_at is not null;

create table if not exists public.app_settings (
  id boolean primary key default true check (id),
  maintenance boolean not null default false,
  gateway_state text not null default 'online' check (gateway_state in ('online','busy','offline')),
  capacity_limit integer check (capacity_limit is null or capacity_limit between 1 and 2000),
  poll_seconds integer not null default 60 check (poll_seconds between 15 and 3600),
  version integer not null default 1,
  reason text,
  updated_by uuid references public.users(id),
  updated_at timestamptz not null default now()
);
insert into public.app_settings(id) values(true) on conflict (id) do nothing;

alter table public.ledger_entries drop constraint if exists ledger_entries_kind_check;
alter table public.ledger_entries add constraint ledger_entries_kind_check
  check (kind in ('grant','purchase','call','refund','adjustment','voucher'));

alter table public.vouchers enable row level security;
alter table public.voucher_redemptions enable row level security;
alter table public.app_settings enable row level security;

do $$
begin
  if exists(select 1 from pg_roles where rolname='anon') then
    execute 'revoke all privileges on public.vouchers, public.voucher_redemptions, public.app_settings from anon';
  end if;
  if exists(select 1 from pg_roles where rolname='authenticated') then
    execute 'revoke all privileges on public.vouchers, public.voucher_redemptions, public.app_settings from authenticated';
  end if;
end $$;
