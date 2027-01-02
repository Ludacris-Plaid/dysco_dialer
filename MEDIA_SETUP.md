# Carrier audio V8 upgrade

This is a source release. Stage it before switching production traffic. Preserve your current build, database backup, secrets and working FreeSWITCH configuration for rollback. No pricing, account balances, voice billing increments or carrier rate changes are part of this patch.

## Required before upgrading

Production now validates PUBLIC_IP and requires authenticated TURN. Configure both before restarting the app. Keep all secrets outside the ZIP and web root. Continue using your existing Telegram, SIPUP, database, payment and SIP settings. Use CALL_PROVIDER=freeswitch and DEV_AUTH=false for live service.

1. Set PUBLIC_IP to the public IPv4 address that actually forwards media to FreeSWITCH. Use the same address in the app and the FreeSWITCH renderer. Validation rejects example and private addresses but cannot determine whether a public address belongs to this host. Check both SIP profiles and the advertised SDP address against the actual mapping.
2. Choose one relay method below. Confirm that relay candidates appear on a real test device. Do not reuse demo credentials.
3. Leave TRUSTED_ICE_CIDRS empty for Internet clients. If a directly routed LAN or VPN needs private candidates, list only those reachable network prefixes, separated by commas. For example, 10.44.0.0/24. The renderer accepts private IPv4 /16 through /32. Use TURN for isolated mobile networks.
4. Keep SIP_WSS_URL on the production WSS hostname with a valid certificate. Replace sample SNI names and upstream addresses in any proxy config you use. The HTTPS proxy does not forward UDP media.
5. Use the normal application build and deployment workflow. Run the following in a private staging workspace on the media host. Confirm that your expected gateways were included. The renderer now refuses a nonempty destination to preserve existing files.

```sh
umask 077
node --env-file=.env scripts/render-freeswitch.mjs ./media-staging
sh deploy/media-firewall.sh media
```

Review the generated XML and merge it with your installed FreeSWITCH configuration. Preserve certificates, recordings, private ESL and XML access controls. Apply profile changes during a maintenance window after draining calls. Keep the previous profile files for rollback. Deploy the updated public files together with the backend and reopen the Telegram Mini App.

## Relay options

**Managed TURN**. Set ICE_SERVERS_JSON to your provider's JSON array with urls, username and credential. Include UDP and a TCP or TLS fallback. Leave TURN_HOST and TURN_SHARED_SECRET empty. Entries are delivered to authenticated web clients, so use client credentials suitable for distribution. Never place an account API secret in this array.

**Self-hosted coturn**. Use a dedicated, directly bound public IPv4 relay with a matching DNS name and TLS certificate. Set TURN_HOST to that hostname, TURN_PUBLIC_IP to the relay IPv4 and TURN_SHARED_SECRET to a new random secret generated with `openssl rand -hex 32`. Keep the shared secret on the server. The app issues temporary credentials that cover the SIP registration and maximum call duration. Keep both system clocks synchronized.

On the relay host supply only the four variables PUBLIC_IP, TURN_HOST, TURN_PUBLIC_IP and TURN_SHARED_SECRET in a private relay.env. Install coturn and run the following from the source directory.

```sh
node --env-file=relay.env scripts/render-turn.mjs ./turnserver.new.conf
sh deploy/media-firewall.sh relay
```

Review the generated file and install it as the configuration used by your coturn service. Restrict access to the service account. Install its certificate chain and key at /etc/turn/tls/fullchain.pem and /etc/turn/tls/privkey.pem with appropriate permissions. Start or reload coturn. The template limits relay peers to the specified FreeSWITCH address. It assumes separate hosts with direct public routing. For other network layouts use your provider's deployment settings. Configuration reference at https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf

## Network rules

The firewall script only previews rules by default. On a host already using active UFW, apply the reviewed rules with `sudo sh deploy/media-firewall.sh media --apply` on FreeSWITCH or `sudo sh deploy/media-firewall.sh relay --apply` on your separate coturn host. It does not reset the firewall. Mirror the required ports in cloud firewalls, NAT and any container port mappings. Preserve UDP port numbers and permit return traffic.

| Host | Inbound ports | Purpose |
| --- | --- | --- |
| FreeSWITCH | UDP 16384–16484 | WebRTC and carrier RTP |
| App / WSS proxy | TCP 443 | HTTPS and SIP signaling |
| Self-hosted relay | UDP and TCP 3478, TCP 5349 | TURN and TLS fallback |
| Self-hosted relay | UDP 49160–49260 | Relay allocations |

Do not expose ESL or the XML directory endpoint to the public. Keep any required provider SIP rules scoped to the carrier.

## Confirm with a short authorized test call

Use Telegram on Wi-Fi and mobile data. Use a consenting tester and account for normal connected-call charges. Verify both people hear distinct spoken phrases immediately after answer and again after 30 seconds. Repeat after mute, hold and returning to the app. Test a restricted network and confirm relay selection using WebRTC diagnostics or coturn logs. Check both FreeSWITCH legs for increasing received and transmitted RTP counters. Keep tokens, phone numbers and SDP out of shared logs.

- V8 stops ringing without closing the ringback context at answer. Each voice call starts with a cloned microphone track and neutral effects. Opening the effects panel is passive. Reset restores unprocessed audio.
- When input is interrupted, the app attempts one recovery after about two seconds while visible, connected, unmuted and off hold. Five healthy seconds rearm automatic recovery. Restore mic allows a user-initiated retry, including when the browser reports a live but silent track. Enable sound retries blocked playback.
- The media panel shows both browser packet counters. Six seconds with no progress produces a warning. Packet flow is not proof of audible speech. Silence suppression can also pause packet counts. A WebRTC connection that remains in setup times out after 20 seconds. Billing still follows the carrier's connected duration.
- If the mic level moves and outgoing packets increase but the customer hears silence, compare browser-to-FreeSWITCH inbound RTP with FreeSWITCH-to-carrier outbound RTP and check audio levels on both legs. If the browser has no usable ICE route, verify the relay, advertised IP and UDP mappings.
- Roll back the app and media configuration together if either direction fails. Do not promote a release based on simulated audio alone.
