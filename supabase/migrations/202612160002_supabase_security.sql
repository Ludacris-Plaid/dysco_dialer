-- The Node API is the only application data-plane client. Enable RLS everywhere and
-- remove Supabase Data API privileges so no table is exposed without an explicit policy.
do $$
declare table_row record;
begin
  for table_row in select tablename from pg_tables where schemaname='public' loop
    execute format('alter table public.%I enable row level security', table_row.tablename);
  end loop;
  if exists(select 1 from pg_roles where rolname='anon') then
    execute 'revoke all privileges on all tables in schema public from anon';
    execute 'revoke all privileges on all sequences in schema public from anon';
  end if;
  if exists(select 1 from pg_roles where rolname='authenticated') then
    execute 'revoke all privileges on all tables in schema public from authenticated';
    execute 'revoke all privileges on all sequences in schema public from authenticated';
  end if;
end $$;
