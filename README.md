# Dysco V8

Start with [V8_UPGRADE.md](V8_UPGRADE.md). It supersedes earlier release notes.

**Voice deployment update** — Read [MEDIA_SETUP.md](MEDIA_SETUP.md) before upgrading. Production requires authenticated TURN and a valid PUBLIC_IP.

## Branding and video-call walkthrough

The supplied purple header emblem is used in both layouts. See [VIDEO_CALL_USER_EXPERIENCE.md](VIDEO_CALL_USER_EXPERIENCE.md) for the native outgoing video-call journey and live-integration status.

# Latest audit and deployment

Read [FULL_AUDIT_AND_LIVE_ACCEPTANCE.md](FULL_AUDIT_AND_LIVE_ACCEPTANCE.md) first for the Vercel/Vast setup repair, current audit tests, host diagnostics, and native outgoing video-call acceptance criteria. Real calls are pending live verification.

# Cloud Android update

See [CLOUD_ANDROID_UPGRADE.md](CLOUD_ANDROID_UPGRADE.md) for the existing Android cloud agent repair, deployment checklist, and call-only billing limitations before deployment.

# Dysco Dialer MVP

> **Debugged source snapshot — December 27, 2026.** Read [DEBUG_REPORT.md](DEBUG_REPORT.md) before running. This snapshot contains generic infrastructure, UI startup, payment integrity and test-safety fixes, not a production approval. Live telecom, arbitrary caller-ID, face/voice transformation and identity-verification features were not tested or repaired. Do not deploy features for impersonation or bypassing identity checks. Confirm Telegram/payment policies and applicable telecom requirements before commercial launch. Credentials from the input archive are intentionally excluded; rotate any potentially exposed secrets.

**Quick isolated checks (no database or live providers):**

```bash
npm ci
npm run check:local
```

For local mock development and full database integration tests, see the exact instructions in DEBUG_REPORT.md. Both UI skins now default to the same-origin API; old hard-coded remote backend routing has been removed. Do not launch a development-authenticated server publicly.


Telegram Mini App for caller-ID spoofed outbound calling with prepaid NXT credits funded by BTC, LTC, or USDT TRC-20 through NOWPayments.

One application, one database, one API. The browser UI contains dialer, active call, history, contacts, wallet, crypto checkout, profile, and owner administration.

## Deployment

- Frontend: Vercel project `dysco-dialer`, production URL `https://dysco-dialer-eta.vercel.app`.
- Backend API: `https://148.116.71.38.nip.io`.
- Browser media WSS: `wss://ws.148.116.71.38.nip.io`.
- Supabase: project `yifujdstwpzfvznwjlpi`, PostgreSQL pooler `aws-0-us-west-2.pooler.supabase.com:5432`.

The Vercel frontend talks to the backend API through CORS. Set `ALLOWED_ORIGINS` to the Vercel production origin. The backend host uses nginx SNI stream routing on port 443 so WSS reaches FreeSWITCH while normal HTTPS reaches the API. Templates are in `deploy/nginx-dysco.conf` and `deploy/nginx-stream.conf`.

## Standard voice pricing (updated)

The default voice rate is **USD $0.50 per minute** (50 NXT, or 0.50 DTK). The migration
`202612270020_half_dollar_voice_rate.sql` updates enabled rates while maintaining the
existing 3x wholesale-cost floor. A high-cost destination can therefore have a higher
rate; existing disabled destinations stay disabled. Existing wallet amounts, package
values, prior call charges, in-progress call snapshots, and separate video prices are
unchanged. Voice calls now use per-second billing from the first billable connected second, with no one-minute minimum.

See [PRICING_UPDATE.md](PRICING_UPDATE.md) and [PER_SECOND_BILLING.md](PER_SECOND_BILLING.md) for exact conversions and integration checks.

## Stack

- Supabase PostgreSQL for all persistent state, durable call jobs, wallet ledger, gateway leases, call events, orders, CDR imports, and audits.
- Node.js ESM HTTP server with direct PostgreSQL transactions through `pg`.
- Telegram Mini App authentication using signed `initData`; no Supabase Auth dependency.
- SIP.js over WSS to FreeSWITCH for browser media.
- FreeSWITCH ESL origination through four independent SIPUP device gateways.
- NOWPayments REST API and signed IPN callbacks for in-app crypto payment.
- PostgreSQL `SKIP LOCKED` jobs, leases, and row locks. No extra Redis requirement.

## Calling model

Every call requires two values:

- `callerId`: any 3 to 32 digit caller ID, optional leading `+`. No approval or ownership verification.
- `destination`: E.164 destination number.

FreeSWITCH originates the browser A-leg and bridges to the SIPUP B-leg. The requested caller ID is written to the outbound channel with:

- `origination_caller_id_number` and `effective_caller_id_number`
- `sip_from_user` / `sip_from_host`
- `sip_h_P-Asserted-Identity`
- `sip_h_Remote-Party-ID`

The four SIPUP gateways are interchangeable capacity pools. A line is selected by health, registration, and available lease count. The device fallback caller ID is never required for spoofing. Never call SIPUP device PATCH for each call.

Billing starts only on remote B-leg answer. FreeSWITCH schedules a server-side hangup at the authorized cap. Hangup terminates both legs. SIPUP CDR rows import into Supabase and match calls by destination, caller ID, and duration for reconciliation and margin reporting.

## Payments

Checkout happens entirely in the Telegram Mini App:

1. Server creates a local order and price snapshot.
2. NOWPayments creates a payment for `btc`, `ltc`, or `usdttrc20`.
3. App displays QR, address, exact amount, network, expiry, and provider status.
4. App polls the server; the server polls NOWPayments and also reconciles unresolved orders periodically.
5. Signed IPN callbacks use the same reconciliation function.
6. Credit occurs once only after `finished`, exact asset, exact USD price, exact order, and `actually_paid >= pay_amount`.
7. Wrong asset, price mismatch, and underpayment never credit.

No Telegram Stars. No hosted checkout redirect required.

## Run locally

```sh
npm install
npm run build:client
cp .env.example .env
# Fill DATABASE_URL, SESSION_SECRET, and provider settings.
npm start
```

The app runs on `http://127.0.0.1:8787` by default. No populated local .env is distributed. Copy .env.example and configure a disposable local database.

`NODE_ENV=development`, `DEV_AUTH=true`, `CALL_PROVIDER=mock`, and `PAYMENTS_PROVIDER=mock` are transport adapters for local development without Telegram, SIPUP, FreeSWITCH, or NOWPayments credentials. The UI, schema, API, wallet, jobs, and call state machine are the same production paths. Production configuration requires real Telegram, NOWPayments, FreeSWITCH, and Supabase settings.

Migrations in `supabase/migrations/` are applied automatically at startup through `schema_migrations`, and can also be deployed with the Supabase CLI:

```sh
supabase db push
```

The migrations enable RLS on every public table and revoke Supabase Data API privileges from `anon` and `authenticated`. The Node API is the only data-plane client.

## Configuration

See `.env.example`. Production requires HTTPS `PUBLIC_ORIGIN`, strong `SESSION_SECRET`, Telegram bot token and owner ID, Supabase URL and secret key, NOWPayments API key and IPN secret, FreeSWITCH ESL/XML credentials, SIP domain/WSS URL, and SIPUP line credentials.

Set the NOWPayments IPN callback to:

```text
https://YOUR_DOMAIN/hooks/nowpayments
```

Telegram Mini App URL points to the same HTTPS origin.

## FreeSWITCH

Templates are under `freeswitch/conf/`:

- internal WSS profile
- dynamic directory and dialplan through XML-CURL
- ESL configuration
- four independent SIPUP gateway registrations
- required module list

Render them with deployment values:

```sh
node --env-file=.env scripts/render-freeswitch.mjs ./media-staging
```

See `freeswitch/README.md` and `docs/OPERATIONS.md`.

## API

See `docs/API.md`. Core routes include:

- `POST /api/auth`, `GET /api/me`, `POST /api/voice/credentials`
- `POST /api/quote`, `POST /api/calls`, `GET /api/calls/:id`, `POST /api/calls/:id/end`
- `GET /api/wallet`, `POST /api/orders`, `POST /api/orders/:id/sync`
- `GET/POST /api/contacts`
- owner routes under `/api/admin`
- `POST /hooks/nowpayments`, `POST /freeswitch/xml`

## Tests

```sh
npm run check
```

Tests run against PostgreSQL. Default test database:

```text
postgresql://dysco:dysco@127.0.0.1:55432/dysco_test
```

Override with `TEST_DATABASE_URL` only for a local, disposable database whose name ends in `_test`. The integration tests DROP the public schema; never use a database containing real data. Tests cover authentication, caller-ID validation, exact payment rules, idempotent reservations, concurrent line capacity, ledger integrity, mock carrier cap, FreeSWITCH event billing, IPN signature verification, and the complete HTTP workflow.

## Production adapters

Set `CALL_PROVIDER=freeswitch` for SIP.js, FreeSWITCH, ESL, and SIPUP. Set `PAYMENTS_PROVIDER=nowpayments` for real crypto checkout. Both adapters already drive the same UI and API.

Before charging real callers, run a controlled SIPUP canary to confirm which CLI header the selected route honors and confirm SIP TLS/SRTP, source IP, codec, capacity, and CDR timing with SIPUP support.
