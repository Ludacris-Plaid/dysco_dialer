-- Per-call receipt extras: CNAM preview and client signal quality snapshot.
alter table public.calls add column if not exists cnam_preview text;
alter table public.calls add column if not exists signal_quality jsonb;
create index if not exists calls_cnam_preview_idx on public.calls(tenant_id, created_at desc) where cnam_preview is not null;
