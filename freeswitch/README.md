**Voice deployment update** — Follow [MEDIA_SETUP.md](../MEDIA_SETUP.md) for TURN, staging, firewall and verification.

# FreeSWITCH SIPUP edge

The `conf/` tree contains templates for:

- internal profile with WebSocket `:5066` and WSS `:7443`
- dynamic directory and dialplan fetched from the Node API by `mod_xml_curl`
- ESL on private networking
- four independent SIPUP gateway registrations
- module list

Render with:

```sh
node --env-file=.env scripts/render-freeswitch.mjs ./media-staging
```

Provide a valid TLS certificate and key at `/etc/freeswitch/tls/wss.pem` (unless the WSS endpoint is terminated by a proxy that forwards to FreeSWITCH). Set public SIP WSS URL in `SIP_WSS_URL` to the exact browser-reachable URL.

Calls are originated by the Node worker over ESL. The browser never chooses gateway or destination directly. The dialplan rejects direct browser dialing. The outbound caller ID comes from server-supplied FreeSWITCH channel variables and is placed in From, P-Asserted-Identity, and Remote-Party-ID.

Keep ESL and XML-CURL on private networks. Open SIP WSS and RTP only as required. FreeSWITCH registration state is probed through `sofia status gateway sipup_01`.

See `docs/OPERATIONS.md` for firewall, credentials, TLS, and live canary checks.
