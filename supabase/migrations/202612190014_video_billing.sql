-- Video session metering: per-minute rate and settled charge.
alter table public.video_sessions add column if not exists rate_milli_per_min bigint not null default 0 check (rate_milli_per_min >= 0);
alter table public.video_sessions add column if not exists charge_milli bigint not null default 0 check (charge_milli >= 0);
