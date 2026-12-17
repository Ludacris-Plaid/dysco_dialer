# Dysco Dialer — source bundle contents

This archive contains the complete source files currently implemented in this repository. Secrets, provider passwords, API tokens, local databases and generated dependency bundles are excluded.

## Included implementation

- Responsive Dysco Dialer frontend with separate Caller ID and Destination fields.
- Node.js HTTP API, Telegram authentication, tenant scope, demo wallet, ledger, call lifecycle, NOWPayments integration starter and admin surface.
- Tenant-scoped Caller ID inventory, pending submission and owner verification workflow.
- SIPUP REST client for documented account, device, Caller ID configuration and CDR endpoints.
- FreeSWITCH ESL command client and four-line gateway pool allocator.
- Four independent SIPUP gateway XML templates.
- Supabase PostgreSQL migration with RLS, caller-ID pending guard, tenant bootstrap, atomic wallet reservation and service-side settlement functions.
- SQLite local runtime schema and migration compatibility.
- API documentation, operations guide, AI assembly guide, implementation status and tests.

## Production status

The local SQLite demo and its automated tests are working. The Supabase migration is provided but the current Node repositories still use SQLite. The FreeSWITCH and SIPUP modules are integration components; the end-to-end browser WebRTC call path is not complete. The active live voice adapter remains Twilio-specific. No SIPUP/Supabase credentials or live external validation are included. See `docs/IMPLEMENTATION_STATUS.md`.

## Run locally

Requires Node.js 22.13+.

```sh
cp .env.example .env
npm start
```

Open http://127.0.0.1:8787. Demo Caller ID: `+17805550100`. Demo destination: `+12125550148`.

```sh
npm run check
```
