# Supabase production database

Apply `migrations/202612150001_dysco_core.sql` with the Supabase CLI against a staging project first. It creates the tenant schema, RLS policies, immutable ledger, caller-ID approval guard, signup bootstrap trigger, atomic `reserve_call` RPC and service-role-only `settle_call` RPC.

The current Node runtime still uses SQLite (`src/store.mjs`). This migration is the production schema foundation, not an active persistence adapter. Do not point production traffic at Supabase until repository calls, wallet operations, auth identity mapping, provider event ingestion and tests have been migrated to Postgres. Keep the service-role key server-only.
