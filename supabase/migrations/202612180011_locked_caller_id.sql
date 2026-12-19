-- Per-user locked caller ID so the dialer can prefill a pinned number.
alter table public.users add column if not exists locked_caller_id text
  check (locked_caller_id is null or locked_caller_id ~ '^\+?[0-9]{3,32}$');
