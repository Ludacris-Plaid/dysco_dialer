-- Per-user locked destination number (mirror of locked_caller_id).
alter table public.users add column if not exists locked_destination text
  check (locked_destination is null or locked_destination ~ '^\+[1-9][0-9]{6,14}$');
