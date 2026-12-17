-- Dysco Dialer production schema. Apply with Supabase CLI after reviewing project settings.
create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  created_at timestamptz not null default now()
);
create table if not exists public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  kind text not null default 'personal' check (kind in ('personal','business','reseller','white_label')),
  created_at timestamptz not null default now()
);
create table if not exists public.memberships (
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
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
  kind text not null,
  created_at timestamptz not null default now()
);
create table if not exists public.ledger_postings (
  id bigint generated always as identity primary key,
  entry_id uuid not null references public.ledger_entries(id),
  account text not null,
  amount_milli bigint not null check (amount_milli <> 0),
  created_at timestamptz not null default now()
);
create or replace function public.reject_ledger_mutation() returns trigger language plpgsql as $$ begin raise exception 'ledger is immutable'; end $$;
drop trigger if exists ledger_entries_immutable on public.ledger_entries;
create trigger ledger_entries_immutable before update or delete on public.ledger_entries for each row execute function public.reject_ledger_mutation();
drop trigger if exists ledger_postings_immutable on public.ledger_postings;
create trigger ledger_postings_immutable before update or delete on public.ledger_postings for each row execute function public.reject_ledger_mutation();

create table if not exists public.caller_id_numbers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  number text not null check (number ~ '^\+[1-9][0-9]{6,14}$'),
  display_name text not null default '',
  status text not null default 'pending' check (status in ('pending','verified','rejected','suspended')),
  verification_method text,
  evidence_ref text,
  verified_at timestamptz,
  verified_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (tenant_id,user_id,number)
);
create index if not exists caller_id_tenant_status_idx on public.caller_id_numbers(tenant_id,status);

create table if not exists public.carrier_accounts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id) on delete cascade,
  provider text not null,
  label text not null,
  enabled boolean not null default false,
  created_at timestamptz not null default now()
);
create table if not exists public.carrier_devices (
  id uuid primary key default gen_random_uuid(),
  carrier_account_id uuid not null references public.carrier_accounts(id) on delete cascade,
  provider_device_id text not null,
  gateway_name text not null unique,
  username_secret_ref text not null,
  password_secret_ref text not null,
  provisioned_caller_id text not null,
  enabled boolean not null default false,
  max_concurrent integer not null default 1 check (max_concurrent > 0),
  created_at timestamptz not null default now(),
  unique (carrier_account_id,provider_device_id)
);

create table if not exists public.rates (
  id uuid primary key default gen_random_uuid(),
  prefix text not null,
  label text not null,
  milli_per_min bigint not null check (milli_per_min > 0),
  enabled boolean not null default false,
  unique(prefix)
);
create table if not exists public.calls (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  user_id uuid not null references public.profiles(id),
  caller_id text not null,
  destination text not null,
  rate_milli_per_min bigint not null,
  max_seconds integer not null check (max_seconds between 1 and 3600),
  hold_milli bigint not null check (hold_milli >= 0),
  state text not null check (state in ('reserved','connecting','ringing','connected','ending','ended','failed','review')),
  gateway_name text,
  provider_call_id text,
  started_at timestamptz,
  ended_at timestamptz,
  seconds integer,
  charge_milli bigint,
  reason text,
  idempotency_key text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id,user_id,idempotency_key)
);
create index if not exists calls_tenant_created_idx on public.calls(tenant_id,created_at desc);
create unique index if not exists one_active_call_per_tenant on public.calls(tenant_id) where state in ('reserved','connecting','ringing','connected','ending','review');
create table if not exists public.call_events (
  id uuid primary key default gen_random_uuid(),
  call_id uuid not null references public.calls(id) on delete cascade,
  event_key text not null unique,
  event_type text not null,
  payload jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create table if not exists public.cdr_imports (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  provider_record_id text,
  content_hash text not null unique,
  raw_record jsonb not null,
  imported_at timestamptz not null default now()
);
create table if not exists public.packages (
  id text primary key,
  usd_cents integer not null check (usd_cents > 0),
  milli_tokens bigint not null check (milli_tokens > 0),
  enabled boolean not null default true
);
create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  user_id uuid not null references public.profiles(id),
  package_id text not null references public.packages(id),
  usd_cents integer not null,
  milli_tokens bigint not null,
  coin text not null,
  status text not null,
  provider_id text unique,
  address text,
  pay_amount numeric(30,12),
  created_at timestamptz not null default now(),
  credited_at timestamptz
);
create table if not exists public.contacts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants(id),
  user_id uuid not null references public.profiles(id),
  name text not null,
  number text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id,user_id,number)
);
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references public.tenants(id),
  actor_id uuid references public.profiles(id),
  action text not null,
  target text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create or replace function public.is_tenant_member(target_tenant uuid)
returns boolean language sql stable security definer set search_path=public as $$
  select exists(select 1 from public.memberships m where m.tenant_id=target_tenant and m.user_id=auth.uid())
$$;
create or replace function public.is_tenant_owner(target_tenant uuid)
returns boolean language sql stable security definer set search_path=public as $$
  select exists(select 1 from public.memberships m where m.tenant_id=target_tenant and m.user_id=auth.uid() and m.role='owner')
$$;

alter table public.profiles enable row level security;
alter table public.tenants enable row level security;
alter table public.memberships enable row level security;
alter table public.wallets enable row level security;
alter table public.ledger_entries enable row level security;
alter table public.ledger_postings enable row level security;
alter table public.caller_id_numbers enable row level security;
alter table public.carrier_accounts enable row level security;
alter table public.carrier_devices enable row level security;
alter table public.rates enable row level security;
alter table public.calls enable row level security;
alter table public.call_events enable row level security;
alter table public.cdr_imports enable row level security;
alter table public.packages enable row level security;
alter table public.orders enable row level security;
alter table public.contacts enable row level security;
alter table public.audit_logs enable row level security;

create policy profiles_self_read on public.profiles for select using (id=auth.uid());
create policy profiles_self_update on public.profiles for update using (id=auth.uid()) with check (id=auth.uid());
create policy tenants_member_read on public.tenants for select using (public.is_tenant_member(id));
create policy memberships_self_read on public.memberships for select using (user_id=auth.uid() or public.is_tenant_owner(tenant_id));
create policy wallets_member_read on public.wallets for select using (public.is_tenant_member(tenant_id));
create policy ledger_member_read on public.ledger_entries for select using (public.is_tenant_member(tenant_id));
create policy postings_member_read on public.ledger_postings for select using (exists(select 1 from public.ledger_entries e where e.id=entry_id and public.is_tenant_member(e.tenant_id)));
create policy caller_ids_member_read on public.caller_id_numbers for select using (public.is_tenant_member(tenant_id));
create policy caller_ids_owner_insert on public.caller_id_numbers for insert with check (user_id=auth.uid() and public.is_tenant_member(tenant_id));
create policy carrier_accounts_owner_read on public.carrier_accounts for select using (tenant_id is null or public.is_tenant_owner(tenant_id));
create policy carrier_devices_owner_read on public.carrier_devices for select using (exists(select 1 from public.carrier_accounts a where a.id=carrier_account_id and (a.tenant_id is null or public.is_tenant_owner(a.tenant_id))));
create policy rates_read_enabled on public.rates for select using (enabled);
create policy calls_member_read on public.calls for select using (public.is_tenant_member(tenant_id));
create policy call_events_member_read on public.call_events for select using (exists(select 1 from public.calls c where c.id=call_id and public.is_tenant_member(c.tenant_id)));
create policy packages_read_enabled on public.packages for select using (enabled);
create policy orders_member_read on public.orders for select using (public.is_tenant_member(tenant_id));
create policy contacts_self_read on public.contacts for select using (user_id=auth.uid() and public.is_tenant_member(tenant_id));
create policy contacts_self_insert on public.contacts for insert with check (user_id=auth.uid() and public.is_tenant_member(tenant_id));
create policy audit_owner_read on public.audit_logs for select using (tenant_id is null or public.is_tenant_owner(tenant_id));

-- Wallet mutations, verification, carrier assignment and call settlement are service-role only.
revoke all on public.wallets, public.ledger_entries, public.ledger_postings, public.carrier_accounts,
  public.carrier_devices, public.calls, public.call_events, public.cdr_imports, public.audit_logs from anon, authenticated;
grant select on public.wallets, public.ledger_entries, public.ledger_postings, public.calls, public.call_events to authenticated;
grant select on public.profiles, public.tenants, public.memberships, public.caller_id_numbers,
  public.rates, public.packages, public.orders, public.contacts to authenticated;
grant insert on public.caller_id_numbers to authenticated;

-- Automatically create a personal workspace for a newly registered Supabase Auth user.
create or replace function public.bootstrap_profile_and_workspace()
returns trigger language plpgsql security definer set search_path=public as $$
declare new_tenant uuid;
begin
  insert into public.profiles(id,display_name)
  values(new.id,coalesce(new.raw_user_meta_data->>'name',new.email,''))
  on conflict (id) do nothing;
  insert into public.tenants(name,kind) values(coalesce(new.raw_user_meta_data->>'name',new.email,'Personal workspace'),'personal') returning id into new_tenant;
  insert into public.memberships(tenant_id,user_id,role) values(new_tenant,new.id,'owner');
  insert into public.wallets(tenant_id) values(new_tenant);
  return new;
end $$;
drop trigger if exists on_auth_user_created_dysco on auth.users;
create trigger on_auth_user_created_dysco after insert on auth.users
for each row execute function public.bootstrap_profile_and_workspace();

-- Users may submit identities, but cannot self-approve them through direct table writes.
create or replace function public.force_caller_id_pending()
returns trigger language plpgsql as $$
begin
  new.status := 'pending';
  new.verification_method := null;
  new.evidence_ref := null;
  new.verified_at := null;
  new.verified_by := null;
  return new;
end $$;
drop trigger if exists caller_id_pending_on_insert on public.caller_id_numbers;
create trigger caller_id_pending_on_insert before insert on public.caller_id_numbers
for each row execute function public.force_caller_id_pending();

-- Atomic, tenant-scoped wallet hold and call authorization.
create or replace function public.reserve_call(
  p_tenant_id uuid,
  p_caller_id text,
  p_destination text,
  p_idempotency_key text
) returns public.calls
language plpgsql security definer set search_path=public as $$
declare
  v_user uuid := auth.uid();
  v_rate bigint;
  v_available bigint;
  v_max_seconds integer;
  v_hold bigint;
  v_label text;
  v_call public.calls;
begin
  if v_user is null then raise exception 'authentication required'; end if;
  if not public.is_tenant_member(p_tenant_id) then raise exception 'workspace access denied'; end if;
  if p_caller_id !~ '^\+[1-9][0-9]{6,14}$' or p_destination !~ '^\+[1-9][0-9]{6,14}$' then
    raise exception 'numbers must be E.164';
  end if;
  if not exists(select 1 from public.caller_id_numbers i where i.tenant_id=p_tenant_id and i.user_id=v_user and i.number=p_caller_id and i.status='verified') then
    raise exception 'caller ID is not verified for this workspace';
  end if;
  select r.milli_per_min,r.label into v_rate,v_label
  from public.rates r where r.enabled and p_destination like r.prefix || '%'
  order by length(r.prefix) desc limit 1;
  if v_rate is null then raise exception 'destination unavailable'; end if;
  select balance_milli-reserved_milli into v_available from public.wallets where tenant_id=p_tenant_id for update;
  if v_available is null or v_available <= 0 then raise exception 'insufficient balance'; end if;
  v_max_seconds := least(600,floor(v_available*60.0/v_rate)::integer);
  if v_max_seconds < 1 then raise exception 'insufficient balance'; end if;
  v_hold := ceil(v_rate*v_max_seconds/60.0)::bigint;
  update public.wallets set reserved_milli=reserved_milli+v_hold,updated_at=now() where tenant_id=p_tenant_id;
  insert into public.calls(tenant_id,user_id,caller_id,destination,rate_milli_per_min,max_seconds,hold_milli,state,idempotency_key)
  values(p_tenant_id,v_user,p_caller_id,p_destination,v_rate,v_max_seconds,v_hold,'reserved',p_idempotency_key)
  returning * into v_call;
  return v_call;
end $$;
revoke all on function public.reserve_call(uuid,text,text,text) from public, anon;
grant execute on function public.reserve_call(uuid,text,text,text) to authenticated;

-- Trusted service-side settlement. A duration mismatch remains in review with its hold intact.
create or replace function public.settle_call(p_call_id uuid,p_seconds integer,p_reason text)
returns public.calls language plpgsql security definer set search_path=public as $$
declare
  v_call public.calls;
  v_charge bigint;
  v_entry uuid;
begin
  select * into v_call from public.calls where id=p_call_id for update;
  if not found then raise exception 'call not found'; end if;
  if v_call.ended_at is not null then return v_call; end if;
  if p_seconds is null or p_seconds < 0 then raise exception 'invalid duration'; end if;
  if p_seconds > v_call.max_seconds then
    update public.calls set state='review',reason='Provider duration exceeds authorization' where id=p_call_id returning * into v_call;
    return v_call;
  end if;
  v_charge := ceil(v_call.rate_milli_per_min*greatest(p_seconds,0)/60.0)::bigint;
  update public.wallets set reserved_milli=reserved_milli-v_call.hold_milli,
    balance_milli=balance_milli-v_charge,updated_at=now() where tenant_id=v_call.tenant_id;
  if v_charge > 0 then
    insert into public.ledger_entries(tenant_id,reference,kind)
    values(v_call.tenant_id,'call:'||p_call_id::text,'call') returning id into v_entry;
    insert into public.ledger_postings(entry_id,account,amount_milli)
    values(v_entry,'wallet:'||v_call.tenant_id::text,-v_charge),(v_entry,'clearing:call',v_charge);
  end if;
  update public.calls set state='ended',ended_at=now(),seconds=p_seconds,charge_milli=v_charge,reason=p_reason
  where id=p_call_id returning * into v_call;
  return v_call;
end $$;
revoke all on function public.settle_call(uuid,integer,text) from public, anon, authenticated;
grant execute on function public.settle_call(uuid,integer,text) to service_role;
