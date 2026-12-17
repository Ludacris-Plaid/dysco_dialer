-- Tenant-scoped carrier lines.
-- A carrier_devices row either belongs to one tenant (tenant_id not null) or, for
-- legacy shared/unassigned lines, may only be claimed via explicit operator action.
-- Calls may only lease a device that belongs to the caller's tenant, so two tenants
-- can never share/overwrite the same SIPUP device caller-id mid-call.

alter table public.carrier_devices
  add column if not exists tenant_id uuid references public.tenants(id) on delete restrict;

create index if not exists carrier_devices_tenant_idx on public.carrier_devices(tenant_id);

-- RLS: every table already enabled; keep data plane server-only (no policies).
