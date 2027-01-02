-- Existing session timestamps represent Android uptime, NOT connected video calls.
alter table public.video_sessions add column if not exists claimed_at timestamptz;
alter table public.video_sessions add column if not exists verified_call_seconds integer not null default 0 check (verified_call_seconds >= 0);
-- Old agents may still exist: end their unresolved sessions without a new debit.
update public.video_sessions
set state='failed', ended_at=now(), end_reason='Cloud Android upgrade: reconnect required', updated_at=now()
where state not in ('ended','failed');
create unique index if not exists one_active_android_host_slot on public.video_sessions(host,slot)
where host is not null and slot is not null and state in ('booting','pairing','ready','ending');
