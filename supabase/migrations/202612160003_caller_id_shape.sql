-- Spoofed caller ID is free-form: 3 to 32 digits with an optional leading plus.
alter table public.calls drop constraint if exists calls_caller_id_check;
alter table public.calls add constraint calls_caller_id_check check (caller_id ~ '^\+?[0-9]{3,32}$');
