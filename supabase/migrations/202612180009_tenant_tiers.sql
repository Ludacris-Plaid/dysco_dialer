-- Tenant tiers: testers, VIPs and customers. Every user owns one personal tenant
-- and all data stays scoped to that tenant.
alter table public.tenants add column if not exists tier text not null default 'customer'
  check (tier in ('customer','vip','tester'));
create index if not exists tenants_tier_idx on public.tenants(tier);
update public.tenants set tier='vip'
  where id in (select m.tenant_id from public.memberships m join public.users u on u.id=m.user_id
               where u.telegram_id='7260656020');
