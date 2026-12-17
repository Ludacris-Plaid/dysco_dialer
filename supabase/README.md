# Supabase migrations

Apply with either:

```sh
supabase db push
```

or start the Node app; `src/server.mjs` applies unapplied SQL files in filename order and records them in `public.schema_migrations`.

Migrations create all MVP tables, seeds, ledger balance trigger, audit immutability, RLS enablement, and Data API privilege revocation. The Node API uses the PostgreSQL connection string directly for transactions and `FOR UPDATE SKIP LOCKED` jobs. Supabase Auth is not required for Telegram-authenticated users.
