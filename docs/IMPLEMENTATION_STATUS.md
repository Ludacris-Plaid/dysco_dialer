# Dysco Dialer — implementation status

This document distinguishes working code from integration scaffolding. It is intentionally blunt so an operator does not mistake a passing local test for a carrier-ready SaaS deployment.

## Implemented and tested in this repository

- Rebranded Dysco Dialer web/Telegram client.
- Separate free-form Caller ID and Destination inputs.
- Server-side E.164 validation and tenant/user-scoped caller-ID inventory.
- Caller-ID submissions default to `pending`; a platform owner must record verification method and evidence before the number can be quoted or used.
- Caller-ID identity is stored on call records and shown in receipts/history.
- Local SQLite demo, prepaid wallet reservation/settlement, immutable ledger postings, Telegram auth validation, NOWPayments integration starter, tenant scoping, admin view.
- SIPUP REST API client for documented account/device/CDR resources, with bounded retry for idempotent GET requests.
- FreeSWITCH ESL command client and gateway-pool selection utility.
- Four independent FreeSWITCH gateway configuration templates.
- Supabase PostgreSQL migration with tenant tables, RLS policies, caller-ID approval guard, atomic call reservation and service-side settlement RPCs.
- Unit and HTTP tests for the local implementation and provider utility modules.

## Not yet production-complete

- The running Node application still uses SQLite as its active store. The Supabase migration is provided but the application repositories have not been cut over to Supabase/Postgres.
- The active live browser voice path in `src/server.mjs` remains the legacy Twilio Voice SDK/TwiML adapter. The FreeSWITCH ESL client is not yet wired into a complete browser WebRTC registration, call origination, event ingestion and settlement pipeline.
- The FreeSWITCH templates do not constitute a complete deployable WebRTC PBX. Internal WSS profile, dynamic directory provisioning, TLS certificates, media firewall and XML-CURL/ESL network hardening must be completed for the target host.
- SIPUP credentials, provider device IDs, provisioned caller identities and account-specific SIP transport details are not included. No carrier call was placed or carrier setting changed by this build.
- Supabase migration has not been applied to a live Supabase project; RLS and RPC behavior need execution against a real project before production.
- NOWPayments, Telegram production auth, browser media and carrier behavior have not been validated with live credentials.

## Production activation gates

1. Apply and test the Supabase migration in a staging project; move all active repositories and transactional operations to Postgres before production.
2. Configure the four SIPUP devices independently in FreeSWITCH using secret-manager values; verify registration and outbound route details with SIPUP.
3. Complete FreeSWITCH WebRTC user provisioning and browser SIP client; wire ESL originate, event socket subscriptions, hangup, CDR correlation and settlement.
4. Test caller-ID presentation only with numbers provisioned/authorized for the relevant account and carrier route.
5. Test idempotency, call concurrency, carrier failure, duplicate events, max-duration enforcement, settlement and RLS isolation.
6. Deploy behind HTTPS and a private ESL network boundary; set production secrets out-of-band.

## Local verification

Run `npm test`. The local suite covers ten tests. These tests do not claim to validate external carrier, Supabase, payment or browser-media behavior.
