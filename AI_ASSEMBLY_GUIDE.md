# Dysco Dialer 2.0 — AI assembly and implementation contract

**Version:** 2.1 implementation status update  
**Product:** Dysco Dialer multi-tenant outbound VoIP SaaS  
**Purpose:** This document is the controlling implementation brief for the coding agent. Read it before editing source.

## Implementation status at 2026-12-15

This repository now includes the two-field Caller ID/Destination dialer, caller-ID submission and owner-verification workflow in the SQLite runtime, SIPUP REST client, FreeSWITCH ESL utility, four gateway templates, gateway pool allocator, Supabase PostgreSQL migration with RLS and reservation/settlement RPCs, and ten passing local tests.

The production cutover is not complete: the active store remains SQLite, the live browser voice adapter remains Twilio, and the SIPUP/FreeSWITCH WebRTC originate/event pipeline is not wired end-to-end. The Supabase migration is not applied to a live project. See `docs/IMPLEMENTATION_STATUS.md`; do not present these integration components as production-ready.

## 0. Instructions to the coding agent

You are the senior full-stack, VoIP, database, security and UX engineer working inside this repository. Inspect the actual source before changing it. Run `npm run check` first and preserve the working demo. Implement in verifiable vertical slices, update tests and documentation, and never represent an untested carrier integration as live-ready.

Preserve the existing Dysco Dialer visual identity, dialer experience, animated Neural Voice Core, history, contacts, prepaid NXT wallet, NOWPayments web checkout, owner-only admin surface and tenant-scoped API behavior unless a requirement below explicitly changes it. Do not replace working features with placeholder screens. Do not commit credentials. Never place SIP passwords, SIPUP API keys, Supabase service-role keys or payment secrets in browser code, Telegram WebApp payloads, source control, logs or client-visible API responses.

**Telephony identity rule:** Customers may type a requested Caller ID into the dialer, but the server must validate it against that tenant/user's approved caller-ID inventory before any carrier configuration or call routing. Do not transmit arbitrary third-party numbers as caller identity. SIPUP states that customers may present only numbers they own or are authorized to use, and that display depends on route and receiving network. The UI may be free-form; carrier use is allowlist-gated.

Do not initiate real calls, alter live SIPUP device settings, spend provider funds, or enable production traffic as part of automated implementation or tests. Use mocked provider adapters and controlled test environments. Production activation requires a separate explicit operator action.

## 1. Repository baseline

This is an executable Node.js ESM starter, not a React/Nest monorepo. Current implementation:

- `public/`: responsive animated HTML/CSS/JS client, dialer, active-call view, wallet, history, profile and admin.
- `src/server.mjs`: native Node HTTP API, Telegram authentication, tenant scope, demo/live switches, Twilio callbacks and NOWPayments handlers.
- `src/store.mjs`, `src/schema.sql`: SQLite persistence, tenant membership, wallet holds, immutable ledger postings and call settlement.
- `src/core.mjs`: identity verification, number normalization, billing and Twilio token helpers.
- `src/voice-client.mjs`: Twilio browser voice client.
- `tests/`: unit and HTTP tests.

The dialer now has separate Caller ID and Destination inputs. Caller ID submission and server-side verification are implemented. The live voice path is still Twilio-specific: it creates a Twilio access token, returns TwiML from `/hooks/twilio/voice`, and stops a Twilio parent call. SQLite is the current store. Preserve the local demo while introducing production adapters and a staged migration to Supabase.

## 2. Product requirements

### 2.1 Main dialer

Replace the single input with two clearly labelled fields:

1. **Caller ID** — free-form phone-number input. The client can accept typing/paste, but the server validates the normalized E.164 value against the caller-ID allowlist for the active tenant and user. Show an explicit validation state: approved, pending verification, rejected, or unavailable for the selected route.
2. **Destination** — international E.164 destination number.

Keep the existing keypad, delete behavior, quote panel, available-credit display, animated transition and call controls. The keypad edits Destination. Caller ID is entered separately. Do not infer or auto-select a caller identity from the destination.

The `/api/quote` request must include both normalized values. The server must validate destination pricing and caller-ID permission. The quote response should include the normalized caller identity, destination, route eligibility, rate, max authorized duration and available wallet balance. The `/api/calls` create request repeats validation; never trust the earlier quote or browser state.

Call history and receipts must show both caller identity and destination, with appropriate privacy masking in list views. Admin audit records must capture caller-ID verification changes and carrier-device assignment changes.

### 2.2 Customer-facing caller-ID management

Add a Caller IDs section in Profile or Settings:

- Add a number and display name.
- Store verification state (`pending`, `verified`, `rejected`, `suspended`).
- Record verification method, evidence reference, verified timestamp, verifier and audit trail.
- Allow a user to select a verified identity in the dialer by typing the number; a suggestion list may appear, but the input remains free-form.
- A typed number not in the verified inventory is rejected before carrier routing. Do not silently substitute another number.
- Provide a support/admin workflow for verification and revocation.

Do not invent a verification method. Implement the workflow as pending until the owner selects and documents an approved verification process (for example, carrier-issued assignment or a documented control/authorization review). Never mark a number verified merely because a user typed it.

## 3. SIPUP carrier architecture

SIPUP is the outbound carrier. It provides SIP devices and outbound termination; it does not provide a hosted PBX. The Dysco Dialer application must operate its own SIP call-control layer.

### 3.1 Four individual SIP lines

The operator has four separate SIPUP devices, each with its own SIP username, SIP password and provisioned Caller ID. Configure four distinct FreeSWITCH Sofia gateways (or equivalent supported SIP PBX endpoints):

- `sipup_01`
- `sipup_02`
- `sipup_03`
- `sipup_04`

Each gateway has independently stored credentials, registration state, health status, provider device ID, configured caller identity and route capabilities. Do not assume the four devices share a username, password, device ID, caller identity or registration state.

Use FreeSWITCH as the first implementation target because it supports SIP registration, call origination, bridge control, DTMF, media handling, call events and CDR integration. Keep a provider-neutral `VoiceProvider` interface so a future carrier can be added without rewriting billing or UI logic.

### 3.2 SIPUP connection details

SIPUP's published setup material identifies `sip.sipup.org` as the SIP server/domain for its softphone setup. Confirm the exact host, transport, port, codecs, registration expiry, outbound proxy (if any), and source-IP requirements against the actual device settings and SIPUP support before production. Do not hardcode assumptions from a generic guide.

Store each line's SIP username/password in the FreeSWITCH secret store or deployment secret manager. Render gateway configuration from server-side templates. Never send SIP credentials to Supabase client sessions or the browser.

### 3.3 SIPUP API adapter

Official API documentation: https://sipup.org/api-docs

Base URL: `https://sipup.org`  
Authentication: `Authorization: Bearer <SIPUP_API_KEY>`  
Use separate least-privilege API keys where practical. Store the token in server-side secrets only.

Documented endpoints and scopes:

| Operation | Method and path | Scope |
|---|---|---|
| Account balance | `GET /api/v1/account/balance` | `account:read` |
| List SIP devices | `GET /api/v1/external/devices` | `devices:read` |
| Device details | `GET /api/v1/external/devices/{deviceId}` | `devices:read` |
| Update device Caller ID | `PATCH /api/v1/external/devices/{deviceId}/caller-id` | `devices:callerid` |
| Read CDR | `GET /api/v1/cdr` | `cdr:read` |
| Export CDR | `GET /api/v1/cdr/export.csv` | `cdr:read` |

The `{deviceId}` is the numeric API device ID, not the SIP username. SIPUP device-list responses do not expose SIP passwords. Do not assume this API can originate a call: the published documentation lists device management and CDR functions, not a REST call-origination endpoint. Calls originate through the SIP connection from FreeSWITCH.

The Caller ID PATCH is a device-level configuration operation. Do not use it as a per-call switch or race multiple customers against one shared device. If a tenant's verified caller ID differs from the provisioned identity, the implementation must first confirm with SIPUP that the device/route supports the requested authorized CLI and whether it is configured in the SIP INVITE or through the device API. Until this is confirmed, use the line's provisioned Caller ID only. Never mutate a shared line's Caller ID for each call.

SIPUP documents per-key rate limits and HTTP errors including 401, 403, 402, 422, 429 and 503. Respect `Retry-After`, use bounded retries with jitter for transient errors, and do not retry non-idempotent updates blindly. Cache account balance according to its documented freshness window rather than polling continuously.

### 3.4 Gateway selection and concurrency

Implement a server-side line allocator:

- Select only a healthy, registered gateway with capacity.
- Enforce per-line concurrent call limits from configured capacity, not guessed defaults.
- Track line reservations atomically in PostgreSQL/Redis before origination.
- Release reservations on confirmed terminal call state or a reconciler decision.
- Add a cooldown and circuit-breaker state after repeated registration or call failures.
- Never fail over an active call to another line. Failover is permitted only before call origination and must be recorded.
- Use round-robin or least-active selection among eligible gateways; make the strategy configurable.
- Keep route restrictions, destination allow/deny lists and per-tenant budgets server-side.

### 3.5 Call lifecycle

The application API creates a call authorization and wallet hold. A worker sends an originate request to FreeSWITCH using a unique call UUID and tenant/call correlation variables. FreeSWITCH reports lifecycle events to a signed internal event endpoint or durable event queue. The backend maps SIP states to application states (`reserved`, `connecting`, `ringing`, `connected`, `ending`, `ended`, `failed`, `review`).

Only confirmed remote answer starts billable duration. The provider's final CDR or trusted call event is the source of final duration and disposition. Duplicate/out-of-order events must be idempotent and must never regress state or double-charge. If final duration is missing or inconsistent, mark the call `review`; do not fabricate a duration or release a hold blindly.

Enforce maximum call duration at FreeSWITCH/provider level, not merely in the browser. End-call must issue a server-side hangup by call UUID. Browser close, tab suspension or Telegram WebView loss must not leave a call unbounded.

No call recording by default. If recording is ever added, require explicit product/legal approval, consent handling, retention controls and separate storage permissions.

## 4. Supabase backend

Use Supabase PostgreSQL as the persistent application database. Supabase Auth may be introduced for standalone web accounts; Telegram identity must continue to be verified server-side. Do not treat Telegram `initDataUnsafe` or a client-supplied Telegram ID as authentication. Map verified external identities to an internal `profiles` record.

Create versioned SQL migrations under `supabase/migrations/`. The coding agent must produce and test:

- `profiles`
- `tenants`
- `memberships`
- `wallets`
- `ledger_entries` and balanced ledger postings
- `caller_id_numbers`
- `carrier_accounts`
- `carrier_devices`
- `calls`
- `call_events`
- `cdr_imports`
- `rates`
- `packages`
- `orders`
- `audit_logs`
- `contacts`
- `auth_replay` or equivalent replay protection

Use UUID primary keys, `timestamptz`, integer minor units for money/token accounting, foreign keys, unique idempotency keys and indexes for tenant/time queries. Use `numeric` for carrier costs when decimal precision is needed; never use floating point for wallet arithmetic.

### 4.1 RLS and permissions

Enable RLS on every tenant-owned table. Policies must derive tenant access from `memberships` joined to `auth.uid()` or a server-verified identity mapping. A user must never set their own tenant role, wallet balance, verification state, call charge, carrier line assignment or admin status.

The Supabase service-role key is server-only. All wallet reservation/settlement, caller-ID verification, carrier allocation and admin mutations run through server-side functions or carefully secured SQL RPCs. Browser clients receive only scoped records. Add cross-tenant isolation tests for every table and RPC.

### 4.2 Wallet and ledger

Preserve prepaid NXT behavior. Wallet holds are transactional and atomic. Use an immutable double-entry ledger with balanced postings and unique references. Quote and call creation are separate; call creation revalidates price and caller-ID eligibility and reserves the maximum authorized amount in one transaction. Settlement releases the hold and posts the exact charge once. A call in review retains the unresolved amount until reconciliation.

Do not trust a carrier estimate from the browser. Reconcile SIPUP CDR rows with internal call IDs where correlation is available. SIPUP's published CDR fields include time, source, caller ID, destination, duration, status and cost; import the raw provider record plus normalized fields and a content hash for deduplication.

## 5. Required API contract changes

Keep the current route naming where practical. Add typed validation and update OpenAPI/docs.

### `POST /api/quote`

Request:

```json
{
  "callerId": "+17805550100",
  "destination": "+12125550199"
}
```

Server behavior:

- Normalize both numbers to E.164.
- Confirm caller ID belongs to the active tenant and is verified/active for this user or tenant policy.
- Confirm at least one configured SIPUP route can serve the destination and caller-ID class.
- Load the current destination tariff and billing increment.
- Return quote, available balance, max authorized duration and selected eligible route class. Do not expose SIP credentials or internal provider secrets.

### `POST /api/calls`

Request repeats `callerId` and `destination`, plus an idempotency key. Server repeats all checks, creates call row and wallet hold atomically, reserves a SIP gateway, then queues call origination. A browser-supplied gateway ID, rate, duration, charge or tenant ID is ignored.

### Call response

Include `id`, `callerId`, `destination`, `state`, `createdAt`, `startedAt`, `endedAt`, `seconds`, `charge`, `reason` and a safe status version. Do not return SIP passwords, FreeSWITCH ESL credentials, SIPUP API tokens or raw internal event payloads.

### Additional routes

- `GET /api/caller-ids` — current tenant's caller-ID records and statuses.
- `POST /api/caller-ids` — submit a number for verification; starts pending only.
- `DELETE /api/caller-ids/{id}` — revoke/remove caller identity if no active call depends on it.
- `GET /api/carrier/status` — owner/admin operational status, never credentials.
- `GET /api/calls` — tenant/user-scoped history with both numbers.
- Internal signed event endpoint — FreeSWITCH lifecycle events; reject unsigned, replayed or malformed payloads.

## 6. Environment and secrets

Add documented variables, with empty values in `.env.example`:

```dotenv
# Supabase server connection
SUPABASE_URL=
SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=
SUPABASE_DB_URL=

# SIPUP management API
SIPUP_API_BASE=https://sipup.org
SIPUP_API_KEY=

# FreeSWITCH control and event integration
FREESWITCH_ESL_HOST=127.0.0.1
FREESWITCH_ESL_PORT=8021
FREESWITCH_ESL_PASSWORD=
FREESWITCH_EVENT_SIGNING_SECRET=

# SIPUP line credentials: secret-manager references in production
SIPUP_01_USERNAME=
SIPUP_01_PASSWORD=
SIPUP_01_DEVICE_ID=
SIPUP_01_PROVISIONED_CALLER_ID=
SIPUP_02_USERNAME=
SIPUP_02_PASSWORD=
SIPUP_02_DEVICE_ID=
SIPUP_02_PROVISIONED_CALLER_ID=
SIPUP_03_USERNAME=
SIPUP_03_PASSWORD=
SIPUP_03_DEVICE_ID=
SIPUP_03_PROVISIONED_CALLER_ID=
SIPUP_04_USERNAME=
SIPUP_04_PASSWORD=
SIPUP_04_DEVICE_ID=
SIPUP_04_PROVISIONED_CALLER_ID=
```

Production should use a secret manager rather than flat environment variables where available. Never place secrets in a Vite `VITE_*` variable.

## 7. UI, backend and code organization

Keep the current starter working while adding modules:

- `src/voice/provider.mjs` — provider interface.
- `src/voice/freeswitch.mjs` — FreeSWITCH ESL originate/hangup adapter.
- `src/voice/gateway-pool.mjs` — four-line allocator and health/capacity tracking.
- `src/carriers/sipup-client.mjs` — SIPUP REST API client.
- `src/calls/service.mjs` — authorization, hold, originate, lifecycle and settlement.
- `src/caller-id/service.mjs` — inventory, verification and authorization.
- `src/db/supabase.mjs` — server-side Supabase client.
- `src/repositories/` — tenant-scoped persistence adapters.
- `supabase/migrations/` — schema and RLS migrations.

The existing Twilio code may remain temporarily behind a provider adapter for regression testing, but remove Twilio-specific UI assumptions from the main production flow once FreeSWITCH is verified. Do not leave two live call paths enabled accidentally. Demo mode remains isolated and cannot reach SIPUP or FreeSWITCH.

## 8. Admin and operations

Add owner-only carrier console:

- Four gateway slots with registration state, last health check, active call count and recent failure reason.
- SIPUP account balance with timestamp/freshness indicator.
- Last CDR import time and import lag.
- Caller-ID verification queue.
- Per-line enable/disable for new calls, with active calls unaffected.
- Destination restrictions, max duration, per-user and per-tenant concurrency limits.
- Immutable audit history for all changes.

Never display passwords or API tokens. A health endpoint may show redacted status only. Add alerts for low SIPUP balance, unregistered gateways, CDR lag, abnormal spend, high failure rate and call concurrency saturation.

## 9. Security, abuse controls and operational boundaries

Implement authentication, tenant isolation, strict E.164 parsing, caller-ID allowlisting, rate limiting, per-tenant budgets, destination allow/deny rules, max duration, concurrency limits, idempotency, event signature validation, replay defense, audit logging and anomaly alerts. Do not provide bulk robocalling, caller-ID impersonation, evasion or unverified caller-ID presentation. The free-form input is a usability feature, not a carrier authorization bypass.

SIPUP says it provides outbound SIP connectivity and does not supply hosted PBX or emergency calling. Do not market Dysco Dialer as an emergency-calling replacement. Review telecom, privacy, marketing/consent, anti-spam, tax, payment and destination-country requirements with qualified counsel and the carrier before production.

## 10. Implementation milestones

1. **Baseline and UI:** run existing tests; implement Caller ID + Destination fields; update quote/call API schemas; add tests proving keypad edits destination only.
2. **Supabase schema:** create migrations, RLS, indexes, ledger RPCs and repository adapter; test tenant isolation and atomic holds.
3. **Caller-ID inventory:** add pending/verified/rejected workflow and server-side allowlist; prove unverified numbers are rejected before call allocation.
4. **SIPUP API client:** implement list devices, read device, update caller ID only for controlled administrative provisioning, read balance and paginated CDR import; mock every API response in tests.
5. **FreeSWITCH:** create four independently authenticated gateway configs, health monitor, allocator, originate/hangup and event adapter; verify in controlled test environment.
6. **Call/billing vertical slice:** reserve credits, allocate gateway, originate, consume events/CDR, settle once; fault-inject duplicate events, worker restarts and provider outages.
7. **Admin and observability:** carrier console, audit, alerts, reconciliation and kill switch for new calls.
8. **Migration and production readiness:** data migration from SQLite, backups/restore, load/security testing, secret rotation, provider confirmation and deployment runbooks.

Each milestone ends with tests, updated docs, a list of changed files and unresolved integration facts. Do not mark a milestone complete based solely on mocked success.

## 11. Mandatory acceptance tests

- Existing demo and tests remain functional.
- Caller ID and destination inputs are distinct; keypad changes destination only.
- Invalid E.164 caller ID or destination rejected.
- Unverified caller ID rejected server-side even if client bypasses UI.
- Caller ID from another tenant rejected.
- Client cannot submit a different tenant, gateway, rate, hold, duration or charge.
- Four SIPUP lines load as separate gateways with distinct credentials and registration states.
- Gateway allocator never assigns an unregistered/disabled/full line.
- Concurrent allocation cannot exceed configured line capacity.
- Caller-ID device update is never performed per call and never races active sessions.
- Duplicate FreeSWITCH events and CDR imports never double-charge.
- Answered duration is billed using configured tariff increment; unanswered calls release the hold after confirmed final state.
- Missing final CDR or mismatched duration enters review.
- Call cap is enforced server-side even if browser disconnects.
- Cross-tenant RLS tests cover every tenant-owned table and RPC.
- Supabase service-role and all carrier secrets are absent from client bundles and logs.
- Demo mode cannot contact SIPUP or FreeSWITCH.

## 12. First prompt for the coding agent

> Read `README.md`, `AI_ASSEMBLY_GUIDE.md`, `docs/SIPUP_INTEGRATION.md`, `docs/API.md`, `docs/OPERATIONS.md` and `docs/FEATURE_MATRIX.md`. Inspect the existing implementation and run `npm run check`. Implement Dysco Dialer 2.0 in milestones, preserving the current visual design and demo. The main dialer must have a free-form Caller ID input and a separate Destination input. Caller ID must be server-validated against the tenant's verified caller-ID inventory; never present arbitrary third-party numbers. Integrate four separately authenticated SIPUP SIP devices through four FreeSWITCH gateways. Use the SIPUP API only for documented account/device/Caller-ID/CDR operations; calls originate over SIP from FreeSWITCH, not a guessed REST endpoint. Migrate persistent data to Supabase with RLS, immutable ledger, atomic wallet holds and idempotent settlement. Keep all secrets server-side. Do not initiate live calls, change live carrier device settings, or spend funds. Mock provider interactions in tests and clearly label every unverified live integration. Start with milestone 1 and continue through complete tested vertical slices. Update all docs and tests as you go.

## 13. References

- SIPUP API documentation: https://sipup.org/api-docs
- SIPUP outbound SIP trunks and Caller ID conditions: https://sipup.org/outbound-sip-trunks
- SIPUP FAQ and device setup: https://sipup.org/faqs
- SIPUP setup instructions: https://sipup.org/instructions
- Supabase Auth: https://supabase.com/docs/guides/auth
- Supabase Row Level Security: https://supabase.com/docs/guides/database/postgres/row-level-security
- FreeSWITCH documentation: https://developer.signalwire.com/freeswitch/
- Telegram Mini Apps: https://core.telegram.org/bots/webapps
- NOWPayments API: https://documenter.getpostman.com/view/7907941/S1a32n38

---

## Appendix A — Existing starter notes

The current starter is Node 22.13+ ESM and uses SQLite/Twilio. `npm run check` runs syntax and test checks. `npm start` launches demo mode on loopback. Keep demo mode local-only. The original `.env.example` contains Twilio variables; remove or deprecate them only after the replacement provider adapter and regression tests are complete. The existing NOWPayments/Telegram surface restrictions in the source remain in force until separately reviewed.
