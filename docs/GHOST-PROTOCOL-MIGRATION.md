# Ghost Protocol UI migration

## Rollback / feature flag

- Default `/` serves the Ghost Protocol UI (`public/ghost/index.html`).
- Legacy UI is still served at `/classic` and remains untouched (`public/index.html`, `public/app.js`, `public/style.css`).
- Set `UI_VARIANT=classic` to serve the legacy UI at `/`.
- Ghost Protocol assets live under `public/ghost/` (`brand.css`, `ambient.js`, `audio.js`, `app.js`, `assets/`).

## Wired to existing backend (no schema or pricing changes)

- Auth: Telegram `initData` -> `POST /api/auth`, session stored in `sessionStorage` (`dysco-session`).
- Config / health: `GET /api/config`, `GET /health`.
- Dialer: free-form caller ID + destination, `POST /api/quote`, `POST /api/calls` with idempotency key.
- Media: SIP.js WebRTC (same `vendor.js` build), persistent microphone permission, browser ringback tone, mute, hold (local media), DTMF, Voice FX, live AudioScope from real local/remote media streams, WebRTC `getStats` metrics for RTT/loss/jitter/codec.
- Call lifecycle: `GET /api/calls/:id` polling, `POST /api/calls/:id/end`, post-call last-session summary. Billing remains server-side (1 DTK = $1 = 100000 milli-NXT per started minute, 1-minute minimum for connected calls).
- Stats: derived from `GET /api/calls` (search, date range, 7-day activity, CSV export with formula-injection escaping).
- Wallet: `GET /api/wallet`, `GET /api/packages`, `GET /api/orders`, `POST /api/orders`, `POST /api/orders/:id/sync`, QR code, ledger history. DTK display is a display conversion (100000 milli-NXT = 1 DTK = $1); backend ledger units unchanged.
- Contacts: `GET /api/contacts`, `POST /api/contacts`.
- Admin (server-authorized `me.admin`): overview, carrier lines + provisioning, rates list + add/update, live calls + review resolve, orders, health + carrier health refresh + CDR sync.

## Intentionally not invented (existing backend has no matching capability yet)

- Voucher table/redemption endpoint (demo vouchers removed from production UI).
- Admin user management, balance adjustment, invoice archive/restore, audit viewer, maintenance/control toggles.
- Server-side stats aggregation/cursor pagination (current UI computes from the existing capped call list).
- Public real-time health summary beyond `/health` (header status uses `/health` + last quote line capacity).

These can be added as additive migrations/endpoints once approved; no existing tables or pricing were modified.

## Verification

- `npm run check` (28 tests pass).
- Live browser test against `https://148.116.71.38.nip.io`: Telegram auth stub, header balance/profile, quote, stats, wallet, admin views, live outbound call to `+15873358767` (answered, 2-way RTP with MOS 4.5/0 flaws on clean run), `PCMU`, RTT/loss/jitter readouts, clean receipt.
- Legacy UI at `/classic` still places and settles calls normally.
