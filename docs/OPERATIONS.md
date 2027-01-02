**Voice deployment update** — Follow [MEDIA_SETUP.md](../MEDIA_SETUP.md) for TURN, staging, firewall and verification.

# Operations

## Supabase

- Create a Supabase project and copy the direct or pooled PostgreSQL connection string into `DATABASE_URL`.
- Startup applies ordered SQL files from `supabase/migrations/` and records them in `public.schema_migrations`.
- Migrations enable RLS on every public table and revoke direct `anon` and `authenticated` grants. The Node API connects as the database owner/service role and is the only data-plane client.
- Store `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, and `SUPABASE_SECRET_KEY` server-side. The publishable key is reserved for future browser Realtime/Storage use. The secret key must never reach the browser.
- Call recordings are post-MVP. Use a private Supabase Storage bucket and short-lived signed URLs when added.

## Vercel frontend

- Production project: `loving-charmz-alt/dysco-dialer`.
- URL: `https://dysco-dialer-eta.vercel.app`.
- Deploy with `npx vercel deploy --prod --yes` after `vercel link --scope loving-charmz-alt --project dysco-dialer`.
- `vercel.json` serves `public/` through `@vercel/static` and sets CSP headers.
- The client uses same-origin `/api` by default. For split hosting run `node scripts/configure-static-host.mjs API_ORIGIN ANDROID_ORIGIN SIP_WSS_URL` with the actual HTTPS origins and WSS endpoint before deploying. Use an empty quoted second argument when Android is disabled.
- Backend `ALLOWED_ORIGINS` must contain the exact Vercel production origin.
- WSS media URL comes from `/api/voice/credentials`; it is `wss://ws.148.116.71.38.nip.io`.

## Backend nginx and WSS SNI routing

The Oracle VCN exposes only 22, 80, and 443. Port 443 is split with nginx stream and `ssl_preread`:

- SNI `ws.148.116.71.38.nip.io` passes through to FreeSWITCH WSS on `10.0.0.6:7443`.
- Other HTTPS SNI goes to nginx HTTP on `127.0.0.1:8443`, which proxies to Node on `127.0.0.1:3000`.

Certificate for the WSS hostname is obtained with:

```sh
certbot certonly --webroot --webroot-path /var/www/html -d ws.148.116.71.38.nip.io
```

Concatenate `fullchain.pem` and `privkey.pem` into `freeswitch/rendered/tls/wss.pem` after every FreeSWITCH render. Host firewall allows TCP 80, 443, and UDP 16384:16484.

## Telegram Mini App

1. Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME`, and numeric `OWNER_TELEGRAM_ID`.
2. Disable development authentication in production by setting `NODE_ENV=production`.
3. Set the Mini App URL in BotFather to `PUBLIC_ORIGIN` over HTTPS.
4. Confirm `initData` validation with the production bot token. Each signed payload is accepted once and expires after five minutes.

## NOWPayments

1. Create an API key and IPN secret.
2. Set `PAYMENTS_PROVIDER=nowpayments`, `NOWPAYMENTS_API_KEY`, and `NOWPAYMENTS_IPN_SECRET`.
3. Set the IPN callback URL in the server to `${PUBLIC_ORIGIN}/hooks/nowpayments`.
4. Supported customer currencies are `btc`, `ltc`, and `usdttrc20`.
5. The Mini App can poll status without IPN delivery. The server also reconciles unresolved orders every `PAYMENT_RECONCILE_MS`.
6. A finished payment credits only when payment ID, order ID, USD price, asset, and `actually_paid >= pay_amount` all match exactly.
7. Underpayment and mismatches remain uncredited for review.

## FreeSWITCH

Render templates:

```sh
node --env-file=.env scripts/render-freeswitch.mjs ./media-staging
```

Required network paths:

- Telegram WebView to public HTTPS/API origin through nginx.
- Telegram WebView to `wss://ws.148.116.71.38.nip.io`, TLS-passed through nginx SNI stream to FreeSWITCH port `7443`.
- Node app to FreeSWITCH ESL `8021` over private networking only.
- FreeSWITCH to Node app XML-CURL URL over private networking with Basic authentication.
- FreeSWITCH to SIPUP SIP realm `sip.sipup.org` from the registered public source IP.

Required variables:

- `SIP_DOMAIN` internal SIP domain, default `dysco.local`
- `SIP_WSS_URL` public `wss://` URL for SIP.js
- `FREESWITCH_ESL_HOST`, `FREESWITCH_ESL_PORT`, `FREESWITCH_ESL_PASSWORD`
- `FREESWITCH_XML_URL`, `FREESWITCH_XML_USERNAME`, `FREESWITCH_XML_PASSWORD`
- `SIPUP_01_*` through `SIPUP_04_*` credentials, device IDs, caller IDs, capacity

The FreeSWITCH internal profile enables `ws` on 5066 and `wss` on 7443. Mount a valid certificate/key as `/etc/freeswitch/tls/wss.pem`. Open RTP UDP ports 16384:16484 for the host; public WSS arrives through the nginx SNI stream on 443. Do not expose ESL to the public internet.

SIPUP line health is probed through ESL `sofia status gateway <name>`. Calls require `healthy` and `registered`.

## Spoofed caller ID

Originate sends the user-supplied value as:

- From user through `origination_caller_id_number`, `effective_caller_id_number`, and `sip_from_user`
- `P-Asserted-Identity`
- `Remote-Party-ID`

Pin the exact route and header precedence with a controlled call to an authorized test phone before launch. Receiving networks can still rewrite displayed identity.

## Call recovery

- Ringing and origination timeouts are bounded by `call_timeout=30`.
- Remote answer schedules `sched_api` hard hangup at `max_seconds`.
- Worker recovers stale jobs, queued calls, missed hangups, and connected calls past cap.
- A-leg hangup after remote answer kills the B-leg and waits for its hangup event.
- Duration over authorization enters `review` with the wallet hold intact. The owner resolves it from the Admin tab.
- `POST /api/admin/cdr/sync` imports recent SIPUP CDR pages and flags duration mismatches.

## Production gates

- Configure real SIPUP credentials and confirm all four gateways show registered.
- Confirm outbound CLI display and header behavior on every intended destination country.
- Confirm SIPUP concurrent channel limits and route tariffs.
- Fund SIPUP account; monitor balance separately. Low balance is a provider failure even when customer wallet has funds.
- Run a controlled NOWPayments payment for each supported asset and confirm webhook and polling reconciliation.
- Test microphone permission, DTMF, mute, Telegram backgrounding, reload recovery, and hangup from real Telegram clients.
- Back up Supabase and test restoration. Rotate secrets after exposure.
- Set retention and access rules before adding recordings.
