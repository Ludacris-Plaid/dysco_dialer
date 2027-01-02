# Operations

Voice, media and TURN setup: [MEDIA_SETUP.md](../MEDIA_SETUP.md). Product walkthrough: [USER_GUIDE.md](USER_GUIDE.md).

## Runtime layout

| Component | Path / address |
|---|---|
| App release | `/opt/dysco-dialer` |
| systemd unit | `/etc/systemd/system/dysco-dialer.service` |
| Environment | `/opt/dysco-dialer/.env` |
| Node listener | `127.0.0.1:3000` |
| nginx HTTPS | TCP `443`, SNI stream split |
| FreeSWITCH | Docker `safarov/freeswitch:1.10.12`, host network |
| Rendered FreeSWITCH config | `/opt/dysco-dialer/freeswitch/rendered` |
| Recordings volume | `freeswitch_recordings` |
| TURN | coturn, `/etc/turnserver.conf` |

## Deploy a release

```bash
cd /opt/dysco-dialer
sudo systemctl stop dysco-dialer
npm ci --no-audit --no-fund
npm run build:client
node --env-file=.env scripts/render-freeswitch.mjs ./freeswitch/rendered.new
# review gateways and profiles, then:
rm -rf freeswitch/rendered && mv freeswitch/rendered.new freeswitch/rendered
chmod 0750 freeswitch/rendered/recordings
npm prune --omit=dev
sudo docker restart freeswitch
sudo systemctl start dysco-dialer
```

Restart the container whenever the rendered directory inode changes, otherwise the bind mount keeps pointing at the old tree.

Verify:

```bash
curl -fsS https://<app-host>/health
curl -fsS https://<app-host>/api/config
docker exec freeswitch fs_cli -p "$FREESWITCH_ESL_PASSWORD" -x 'sofia status'
systemctl is-active dysco-dialer nginx docker coturn
```

Expected health: `{"ok":true,"billingProbe":1667}`. `/api/config` must show `standardVoiceRateMilli=50000`, one-second increments, zero minimum and the approved call cap.

## nginx and WSS

TCP 443 is split by nginx `stream` + `ssl_preread`:

- SNI `ws.<host>` -> FreeSWITCH `10.0.0.6:7443`
- SNI `turn.<host>` -> coturn `10.0.0.6:5349` when TURN TLS is routed through 443
- every other HTTPS SNI -> nginx HTTP on `127.0.0.1:8443` -> Node `127.0.0.1:3000`

Keep `3000`, `5066`, `7443`, `8021` and PostgreSQL private.

## FreeSWITCH

- Four SIPUP gateways are expected. A line is healthy only when `State=REGED` and not `DOWN`.
- ESL binds `127.0.0.1:8021`; XML-CURL uses `http://127.0.0.1:3000/freeswitch/xml`.
- Internal profile prefers `OPUS,PCMU,PCMA`; carrier profile prefers `PCMA,PCMU,OPUS`.
- RTP range is `16384-16484/udp` and must be open in both host firewall and OCI.
- Replacing `/opt/dysco-dialer/freeswitch/rendered` requires a container restart.

## TURN

- coturn binds UDP/TCP `3478`, TCP `5349`, relay `49160-49260/udp`.
- The app issues HMAC credentials from `TURN_HOST` and `TURN_SHARED_SECRET`.
- TLS certificate and key live at `/etc/turn/tls/fullchain.pem` and `privkey.pem`.
- A renewal deploy hook must copy renewed certificates and restart coturn.
- If OCI blocks TURN ports, keep the managed relay/TLS path active and record the missing cloud rule before blaming the app.

## Database

- Startup applies ordered migrations from `supabase/migrations/` and records them in `public.schema_migrations`.
- RLS is enabled; the Node API is the only data-plane client.
- Keep the current and previous database connection strings in private backups before switching projects.
- Never run the full test suite against production data.

## Telegram and payments

- Validate `initData` with the production bot token; payloads are single-use and expire.
- Set the Mini App URL in BotFather to the HTTPS public origin.
- NOWPayments reconciliation credits only an exact asset, exact price and sufficient `actually_paid`.
- Keep the IPN callback at `${PUBLIC_ORIGIN}/hooks/nowpayments`.

## Backups

Back up together:

- `.env` and database dump
- `/opt/dysco-dialer` release tree (excluding `node_modules`)
- `freeswitch/rendered` and TLS certificates
- recordings volume
- nginx, iptables and coturn configuration

Record the release commit, database project reference and restore command.

## Rollback

1. Drain active calls.
2. Stop `dysco-dialer`.
3. Restore the previous release directory.
4. Restore the matching FreeSWITCH rendered tree and restart the container.
5. Restore `.env` if the database changed.
6. Start the service and verify health, gateways and one short call.

Never overwrite new wallet activity without reconciling it first.
