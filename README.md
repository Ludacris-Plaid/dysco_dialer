# Dysco Dialer V8

Telegram Mini App for outbound voice calls with prepaid DTK credit, per-second billing, live call telemetry and an experimental KYC Studio workspace.

The product guide inside the app is the authoritative walkthrough. It includes an interactive replica of the dialer that explains every control in place. Source: `public/user-guide.js`, styles: `public/user-guide.css`.

## What the app does

- **Voice calling** over SIP.js, WSS and FreeSWITCH, bridged to SIPUP carrier gateways.
- **Custom caller ID** and destination dialing with saved recent values and locks.
- **CNAM lookup** for destination names, with a device-level on/off toggle.
- **Live call screen** with timer, isolated status line, charge/rate, six telemetry boxes, floating END control and inline keypad/FX trays.
- **Voice FX** AudioWorklet chain: pitch, drive, ring, clarity, wet/dry mix and six presets.
- **IRIS outgoing FX monitor** showing the sender track, applied pitch and wet mix.
- **Per-second billing** at the destination rate, with no mandatory one-minute minimum.
- **Wallet and crypto checkout** through NOWPayments with signed reconciliation.
- **Call history, receipts, contacts and recordings** with save/export controls.
- **KYC Studio** experimental cloud Android workspace, clearly labelled and warned.
- **Profile calling options**: microphone volume, speaker volume, call authorization up to 60 minutes and CNAM toggle.
- **Owner administration** for users, lines, rates, orders and service health.

## Current production topology

| Layer | Location |
|---|---|
| App and call worker | Oracle Ubuntu host, systemd `dysco-dialer`, Node on `127.0.0.1:3000` |
| Public HTTPS / WSS | nginx stream SNI on TCP 443 |
| Browser media | FreeSWITCH Docker, host network, WSS `7443`, RTP `16384-16484/udp` |
| TURN | coturn on the media host, UDP/TCP `3478`, TLS `5349`, relay `49160-49260/udp` |
| Carrier | Four SIPUP gateways managed by FreeSWITCH |
| Database | Supabase PostgreSQL through the pooler |
| Payments | NOWPayments API and IPN |

The browser and API are same-origin. nginx routes `ws.<host>` SNI to FreeSWITCH and every other HTTPS SNI to the Node app.

## Audio and media path

1. The client captures the microphone with `getUserMedia` and keeps the original track for analysis.
2. SIP negotiation hands the live track to SIP.js; a fresh capture is installed shortly after answer.
3. FreeSWITCH bridges the browser A-leg to the carrier B-leg.
4. Authenticated TURN credentials are issued per call and delivered in `/api/voice/credentials`.
5. The call screen reports packet flow, RTT, loss, jitter and negotiated codec.

Known constraints:

- A WebView can return a live but silent microphone track. The app exposes `Restore mic`, a silent-mic warning and fresh capture at answer.
- TURN is required for production. STUN-only configurations fail validation.
- A connected call is billed per second even if local audio is silent; end a silent call promptly.

## Repository map

```text
src/                 Node app, API, repository, call worker, FreeSWITCH provider
public/ghost/        Command Center UI and live call screen
public/user-guide.js Interactive product guide and dialer replica
public/voice-fx-worklet.js  AudioWorklet voice chain
freeswitch/conf/     Render templates for FreeSWITCH
scripts/             FreeSWITCH and TURN renderers, deployment helpers
supabase/migrations/ Database schema and rate history
docs/                Operations, API and feature documentation
tests/               Unit and integration tests
```

## Local development

```bash
npm ci
npm run build:client
cp .env.example .env
# Fill DATABASE_URL, SESSION_SECRET and provider settings.
npm start
```

The app listens on `127.0.0.1:8787` by default. Local mock mode can use `DEV_AUTH=true`, `CALL_PROVIDER=mock` and `PAYMENTS_PROVIDER=mock`; never expose that mode publicly.

Checks:

```bash
npm run check:local   # source checks, client build, local tests
npm test              # full suite; requires an isolated disposable database
```

Never run `npm test` against production data. The full suite drops the public schema in the test database.

## Configuration

Copy `.env.example` as the field inventory. Production requires:

- `NODE_ENV=production`, `DEV_AUTH=false`
- `HOST=127.0.0.1`, `PORT=3000`, `PUBLIC_ORIGIN=https://...`
- `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`
- `SESSION_SECRET` of at least 32 random characters
- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, numeric `OWNER_TELEGRAM_ID`
- `NOWPAYMENTS_API_KEY`, `NOWPAYMENTS_IPN_SECRET`
- `CALL_PROVIDER=freeswitch`, `FREESWITCH_ESL_*`, `FREESWITCH_XML_*`
- `SIP_DOMAIN`, `SIP_WSS_URL`, valid `PUBLIC_IP`
- `TURN_HOST`, `TURN_PUBLIC_IP`, `TURN_SHARED_SECRET`
- at least one complete `SIPUP_01_*` line and a provisioned caller ID

Secrets stay in the server environment file. Never ship them to the browser, commit them, or paste them into chat.

## FreeSWITCH deployment

```bash
node --env-file=.env scripts/render-freeswitch.mjs /opt/dysco-dialer/freeswitch/rendered.new
# review profiles and gateways, then swap rendered.new into place
# restart the FreeSWITCH container after changing the bind-mounted tree
```

The production container runs `safarov/freeswitch:1.10.12` with host networking and these volumes:

- `/opt/dysco-dialer/freeswitch/rendered` -> `/etc/freeswitch` (read-only)
- `freeswitch_logs`
- `freeswitch_db`
- `freeswitch_recordings`

Replacing the rendered directory changes the bind-mount inode; restart the container after every swap.

## Network requirements

Public ingress:

- TCP `22`, `80`, `443`
- UDP `16384-16484` for FreeSWITCH media
- UDP/TCP `3478`, TCP `5349`, UDP `49160-49260` for TURN

Keep `3000`, `5066`, `7443`, `8021` and the database private. Mirror every host rule in the OCI security list or NSG.

## Documentation

- [User guide and dialer replica](docs/USER_GUIDE.md)
- [Operations](docs/OPERATIONS.md)
- [Feature matrix](docs/FEATURE_MATRIX.md)
- [API](docs/API.md)
- [Media setup](MEDIA_SETUP.md)
- [V8 upgrade notes](V8_UPGRADE.md)
- [Per-second billing](PER_SECOND_BILLING.md)

## Security and privacy

- Telegram `initData` is validated server-side and replay-protected.
- Supabase RLS is enabled; the Node API is the only data-plane client.
- ESL and XML endpoints stay on loopback.
- Recordings are private files served through authenticated API routes.
- KYC Studio is experimental and carries an explicit in-app warning.
- Use only caller IDs you are authorised to present and call only consenting recipients.
