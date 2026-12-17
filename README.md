# Dysco Dialer · Telegram VoIP SaaS

A runnable Dysco Dialer codebase with a local demo, tenant-scoped Caller ID inventory, prepaid wallet, payment integration starter, SIPUP API client, FreeSWITCH ESL utilities and a Supabase PostgreSQL migration. Credentials are omitted. **This bundle is not yet a production-ready SIPUP/Supabase calling service.** The local demo is functional; the production database cutover and browser-to-FreeSWITCH voice path remain deployment work.

## Start in under a minute

Requires Node.js 22.13+ (Node 22 includes experimental SQLite). No npm installation is needed for the local demo.

```sh
cp .env.example .env
npm start
```

Open http://127.0.0.1:8787. On Windows use `copy .env.example .env` instead of `cp` if necessary. The demo starts with 2,450 NXT and includes the verified demo caller ID `+17805550100`. Enter that caller ID and destination `+12125550148`, press Start Voice Call, observe connecting/ringing/connected animations, end the call, and review the receipt and ledger. Wallet -> package -> currency -> Create demo payment -> Simulate confirmation. No real money or phone calls are involved.

```sh
npm run check
```

To test a standard customer, stop the server, set `DEMO_ADMIN=false`, and restart. To preview the Telegram deployment restrictions, set `SURFACE=telegram`. Demo mode binds only to loopback. Never expose it via a public proxy/tunnel. Do not reuse a demo database in a live deployment.

## Hand off to your AI coding tool

Open this folder as the project root. Read **AI_ASSEMBLY_GUIDE.md** first; it contains the authoritative product brief, architectural decisions, implementation plan, acceptance tests, and the initial agent prompt. See `docs/API.md`, `docs/OPERATIONS.md`, and `docs/FEATURE_MATRIX.md` for precise integration contracts and scope.

## Files

- `public/` — responsive mobile UI, animated Neural Voice Core, dialer, active call, receipt, wallet, history, profile, and admin.
- `src/server.mjs` — HTTP API, session authentication, tenant scoping, NOWPayments and Twilio webhook handlers, demo simulation.
- `src/core.mjs` — verification, number normalization, integer billing, Twilio token helper.
- `src/store.mjs`, `src/schema.sql` — persistent SQLite database, tenant membership, atomic credit reservations, balanced immutable postings.
- `src/voice-client.mjs` — legacy Twilio browser SDK and local QR bundle entrypoint.
- `src/carriers/sipup-client.mjs` — SIPUP account/device/CDR API client.
- `src/voice/freeswitch-esl.mjs` — FreeSWITCH ESL command client.
- `src/voice/gateway-pool.mjs` — health/capacity/identity-aware four-line allocator.
- `freeswitch/` — four SIPUP gateway templates.
- `supabase/migrations/` — PostgreSQL schema, RLS and wallet/call RPC migration.
- `tests/` — local unit and HTTP integration tests.
- `docs/` — API, roadmap, operations, and test output.

## Live integrations

After installing dependencies, build the optional browser provider bundle with `npm install && npm run build:voice`. This dependency build was not executed in the delivery environment. Review package versions, generate a lockfile, and run dependency/security checks. Follow the guide before adding live secrets. Live payments and voice are disabled by default. The standalone web deployment retains BTC, LTC and USDT TRC-20; the Telegram surface has checkout disabled on both client and API due to Telegram digital-goods and blockchain restrictions. Do not add in-app external checkout links or a workaround. Verify service classification and commercial approval before deploying a shared service.

## Dysco Dialer 2.0 implementation brief

The updated target architecture and coding-agent instructions are in `AI_ASSEMBLY_GUIDE.md`. SIPUP-specific API facts, four-device configuration notes and provider questions are in `docs/SIPUP_INTEGRATION.md`.

The dialer now has separate Caller ID and Destination fields. Caller ID entry is free-form, but the server rejects numbers that are not verified for the tenant. Caller-ID submission and admin verification are implemented in the local SQLite application. SIPUP API, FreeSWITCH ESL and gateway-pool modules are included. A Supabase migration defines the intended production schema and transaction functions.

**Production status:** the active application store is still SQLite, and live browser voice still uses the legacy Twilio adapter. The SIPUP/FreeSWITCH browser calling path and Supabase repository cutover are not complete. Read `docs/IMPLEMENTATION_STATUS.md` before deploying.
