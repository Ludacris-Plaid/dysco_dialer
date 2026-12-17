create extension if not exists pgcrypto;

create table if not exists public.users (
  id uuid primary key default gen_random_uuid(),
  telegram_id text not null unique,
  name text not null,
  session_version integer not null default 1 check (session_version > 0),
  created_at timestamptz not null default now()
);

create table if not exists public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null default 'personal' check (kind in ('personal','business','reseller')),
  created_at timestamptz not null default now()
);

create table if not exists public.memberships (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  role text not null check (role in ('owner','member','billing','manager')),
  created_at timestamptz not null default now(),
  primary key (tenant_id,user_id)
);

create table if not exists public.wallets (
  tenant_id uuid primary key references public.tenants(id) on delete cascade,
  balance_milli bigint not null default 0 check (balance_milli >= 0),
  reserved_milli bigint not null default 0 check (reserved_milli >= 0 and reserved_milli <= balance_milli),
  updated_at timestamptz not null default now()
);

create table if not exists public.ledger_entries (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  reference text not null unique,
  kind text not null check (kind in ('grant','purchase','call','refund','adjustment')),
  created_at timestamptz not null default now()
);

create table if not exists public.ledger_postings (
  id bigint generated always as identity primary key,
  entry_id uuid not null references public.ledger_entries(id),
  account text not null,
  amount_milli bigint not null check (amount_milli <> 0),
  created_at timestamptz not null default now()
);

create or replace function public.reject_ledger_mutation() returns trigger
language plpgsql as $$ begin raise exception 'ledger is immutable'; end $$;

drop trigger if exists ledger_entries_immutable on public.ledger_entries;
create trigger ledger_entries_immutable before update or delete on public.ledger_entries
for each row execute function public.reject_ledger_mutation();
drop trigger if exists ledger_postings_immutable on public.ledger_postings;
create trigger ledger_postings_immutable before update or delete on public.ledger_postings
for each row execute function public.reject_ledger_mutation();

create or replace function public.check_ledger_balanced() returns trigger
language plpgsql as $$
declare total bigint;
begin
  select coalesce(sum(amount_milli),0) into total from public.ledger_postings where entry_id = new.entry_id;
  if total <> 0 then raise exception 'ledger entry % is unbalanced: %', new.entry_id, total; end if;
  return null;
end $$;

drop trigger if exists ledger_postings_balanced on public.ledger_postings;
create constraint trigger ledger_postings_balanced after insert on public.ledger_postings
deferrable initially deferred for each row execute function public.check_ledger_balanced();

create table if not exists public.rates (
  prefix text primary key check (prefix ~ '^\+[1-9][0-9]{0,14}$'),
  label text not null,
  milli_per_min bigint not null check (milli_per_min > 0),
  provider_cost_micros_per_min bigint not null default 0 check (provider_cost_micros_per_min >= 0),
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

create table if not exists public.packages (
  id text primary key,
  name text not null,
  usd_cents integer not null check (usd_cents > 0),
  milli_tokens bigint not null check (milli_tokens > 0),
  enabled boolean not null default true
);

create table if not exists public.carrier_devices (
  id uuid primary key default gen_random_uuid(),
  provider text not null default 'sipup' check (provider in ('sipup','mock')),
  gateway_name text not null unique,
  provider_device_id text not null,
  description text not null default '',
  provisioned_caller_id text check (provisioned_caller_id is null or provisioned_caller_id ~ '^\+[1-9][0-9]{6,14}$'),
  max_concurrent integer not null default 1 check (max_concurrent between 1 and 100),
  enabled boolean not null default false,
  healthy boolean not null default false,
  registered boolean not null default false,
  last_health_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (provider, provider_device_id)
);

create table if not exists public.caller_id_numbers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  number text not null check (number ~ '^\+[1-9][0-9]{6,14}$'),
  display_name text not null default '',
  status text not null default 'pending' check (status in ('pending','verified','rejected','suspended')),
  verification_method text,
  evidence_ref text,
  verified_at timestamptz,
  verified_by uuid references public.users(id),
  carrier_device_id uuid references public.carrier_devices(id),
  created_at timestamptz not null default now(),
  unique (tenant_id, user_id, number),
  foreign key (tenant_id, user_id) references public.memberships(tenant_id, user_id) on delete cascade
);
create index if not exists caller_id_tenant_status_idx on public.caller_id_numbers(tenant_id, status);

create table if not exists public.sip_credentials (
  username text primary key,
  password text not null,
  user_id uuid not null references public.users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists public.calls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  caller_id text not null check (caller_id ~ '^\+[1-9][0-9]{6,14}$'),
  destination text not null check (destination ~ '^\+[1-9][0-9]{6,14}$'),
  label text not null,
  rate_milli_per_min bigint not null check (rate_milli_per_min > 0),
  provider_cost_micros_per_min bigint not null default 0 check (provider_cost_micros_per_min >= 0),
  max_seconds integer not null check (max_seconds between 1 and 3600),
  hold_milli bigint not null check (hold_milli >= 0),
  state text not null check (state in ('reserved','queued','connecting','ringing','connected','ending','ended','failed','review')),
  gateway_name text references public.carrier_devices(gateway_name),
  carrier_device_id uuid references public.carrier_devices(id),
  voice_username text,
  a_leg_uuid uuid,
  b_leg_uuid uuid,
  idempotency_key text not null,
  request_fingerprint text not null,
  started_at timestamptz,
  ended_at timestamptz,
  seconds integer check (seconds is null or seconds >= 0),
  charge_milli bigint check (charge_milli is null or charge_milli >= 0),
  provider_cost_micros bigint check (provider_cost_micros is null or provider_cost_micros >= 0),
  reason text,
  reconciliation_status text not null default 'pending' check (reconciliation_status in ('pending','matched','mismatch','not_applicable')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, user_id, idempotency_key),
  foreign key (tenant_id, user_id) references public.memberships(tenant_id, user_id)
);
create unique index if not exists one_active_call_per_tenant on public.calls(tenant_id)
  where state in ('reserved','queued','connecting','ringing','connected','ending','review');
create index if not exists calls_tenant_created_idx on public.calls(tenant_id, created_at desc);
create index if not exists calls_state_idx on public.calls(state);

create table if not exists public.call_jobs (
  id bigint generated always as identity primary key,
  call_id uuid not null unique references public.calls(id) on delete cascade,
  job_type text not null default 'originate' check (job_type in ('originate')),
  state text not null default 'queued' check (state in ('queued','leased','done','cancelled')),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  lease_owner text,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists call_jobs_queue_idx on public.call_jobs(state, available_at);

create table if not exists public.gateway_leases (
  id uuid primary key default gen_random_uuid(),
  carrier_device_id uuid not null references public.carrier_devices(id),
  call_id uuid not null unique references public.calls(id) on delete cascade,
  owner text not null,
  expires_at timestamptz not null,
  released_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists gateway_leases_active_idx on public.gateway_leases(carrier_device_id, released_at, expires_at);

create table if not exists public.call_events (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null references public.calls(id) on delete cascade,
  event_key text not null unique,
  event_type text not null,
  payload jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index if not exists call_events_call_idx on public.call_events(call_id, created_at);

create table if not exists public.cdr_imports (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_record_id text not null,
  content_hash text not null unique,
  call_id uuid references public.calls(id),
  raw_record jsonb not null,
  provider_seconds integer,
  provider_cost numeric(20,8),
  currency text,
  status text not null default 'imported' check (status in ('imported','matched','mismatch','unmatched')),
  imported_at timestamptz not null default now(),
  unique (provider, provider_record_id)
);

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  package_id text not null references public.packages(id),
  usd_cents integer not null check (usd_cents > 0),
  milli_tokens bigint not null check (milli_tokens > 0),
  coin text not null check (coin in ('btc','ltc','usdttrc20')),
  status text not null default 'creating',
  provider text not null default 'nowpayments',
  provider_id text unique,
  address text,
  pay_amount numeric(30,12) check (pay_amount is null or pay_amount > 0),
  actually_paid numeric(30,12),
  price_amount numeric(30,12),
  price_currency text,
  payment_uri text,
  network text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  credited_at timestamptz,
  last_checked_at timestamptz,
  error text,
  foreign key (tenant_id, user_id) references public.memberships(tenant_id, user_id)
);
create index if not exists orders_tenant_created_idx on public.orders(tenant_id, created_at desc);
create index if not exists orders_pending_idx on public.orders(status, last_checked_at) where credited_at is null;

create table if not exists public.contacts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  name text not null check (char_length(name) between 1 and 100),
  number text not null check (number ~ '^\+[1-9][0-9]{6,14}$'),
  created_at timestamptz not null default now(),
  unique (tenant_id, user_id, number),
  foreign key (tenant_id, user_id) references public.memberships(tenant_id, user_id) on delete cascade
);

create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id),
  actor_id uuid references public.users(id),
  action text not null,
  target text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
drop trigger if exists audit_logs_immutable on public.audit_logs;
create trigger audit_logs_immutable before update or delete on public.audit_logs
for each row execute function public.reject_ledger_mutation();
create index if not exists audit_logs_created_idx on public.audit_logs(created_at desc);

create table if not exists public.auth_replay (
  hash text primary key,
  created_at timestamptz not null default now()
);

insert into public.rates(prefix,label,milli_per_min,provider_cost_micros_per_min,enabled) values
  ('+1','North America',10000,8000,true),
  ('+44','United Kingdom',15000,12000,true),
  ('+49','Germany',15000,12000,true),
  ('+91','India',20000,16000,true),
  ('+61','Australia',20000,16000,true),
  ('+63','Philippines',40000,32000,true),
  ('+971','United Arab Emirates',80000,64000,true)
on conflict (prefix) do nothing;

insert into public.packages(id,name,usd_cents,milli_tokens,enabled) values
  ('starter','Starter',500,500000,true),
  ('plus','Plus',1000,1050000,true),
  ('pro','Pro',2500,2750000,true),
  ('elite','Elite',5000,5800000,true)
on conflict (id) do nothing;
