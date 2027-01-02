# Dysco — full code review and live acceptance handoff

**Status:** local source and mocked transport checks passed; real GPU-host video calls are not yet certified. The owner's existing Vast/Android host will be kept. No deployment, new provider purchase, credential use, or external calling was performed.

## Audit scope and changes

| Subsystem | Findings and remediation |
|---|---|
| Ghost dialer | Existing animated UI and standard PSTN pricing preserved. Separate Cloud Android app selector, reconnect, end, remote keyboard, screen and media capability indicators retained. Do not route Cloud Android into a Dysco-to-Dysco protocol. |
| Real Android launch and screen | Uses the existing AVD and ADB agent. Official package inventory supports package-ID APK names and the earlier app-name aliases; report mismatches instead of treating an incorrect package as ready. Screen readiness requires a JPEG with valid dimensions. Rotation-aware tap scaling, bounded frame parsing, cancellation and reconnect improvements. |
| Native app catalogue | Telegram, WhatsApp, Signal, Meet, Zoom, Discord, Teams, Instagram and Browser/Telegram Web can be selected, subject to the operator-provided genuine apps and their compatibility. Telegram Web is a browser target, not a promise of video-call support in every web client. One selected app is installed/launched per isolated lease. |
| Microphone and speaker | User-consented raw PCM only. The browser waits for host acknowledgement, releases media on failure/page exit, handles sample rate and playout buffering. Server validates origin/token, frame lengths, protocol masking and output backlog. Device-exit notifications are surfaced. |
| Camera | Existing AVD native genuine host camera selection remains optional; no new browser-camera forwarding mechanism has been implemented. The UI explicitly distinguishes a physical host camera from the user's remote camera. A supported genuine passthrough method must be confirmed on the actual host. Retired identity substitution, simulated camera, voice cloning and verification automation are not part of this supported service. |
| Cloud lease and tenancy | Serialized queue admission, explicit enabled app check, single configured host identity and slot, no completed-session stream token, no stream token in admin session list, stale lease cleanup. New lease wipes clean AVD data and disables snapshots; no persistent third-party login is promised. |
| Billing | Standard voice remains $0.50/min equivalent with no one-minute minimum (higher-cost destinations can still use different rates). Cloud video bills only verified connected seconds, never startup/idle time. Without a real verified call event integration, it is free/unmetered. This is not yet a prepaid video balance enforcement system. |
| Auth and admin | General API authentication now uses the Authorization bearer header; recording playback fetches a private blob without embedding the user session token in a URL. Invalid JSON body shape rejected. Non-owner remains blocked from admin routes. |
| Payments/wallet | Existing NOWPayments BTC/LTC/USDT TRC20 validation, payment amount and denomination checks, and pricing regressions tested locally. No live transaction or wallet credited during this review. Database-backed ledger and payment settlement still require the disposable PostgreSQL suite. |
| Vast lifecycle | Failed provider stop isn't falsely displayed as off; idle manager doesn't intentionally stop active Android leases; owner stop is blocked during a live lease. Persisted provider-state file gets owner-only permissions. No live Vast API call was made. |
| Vercel split-host deployment | Current checked-in static configuration previously only allowed same-origin connections and defaulted to /api. Added configuration generator for explicit existing HTTPS API, Android stream and WSS hosts. No Vercel project was changed or deployed. |

## How to assemble on the existing infrastructure

1. Preserve a DB backup and existing secrets outside Git. Review the earlier `CLOUD_ANDROID_UPGRADE.md` for the remote agent migration. This bundle contains all source, including the prior change to call-only video metering.
2. Run `npm ci` and `npm run check:local`. Test the database separately using `deploy/docker-compose.test.yml` and the disposable local DB settings in `README.md`. The integration tests reset the test database. Never run them against production.
3. Set `VIDEO_HOST_NAME` to the **same** stable value in backend and Android agent environment (default android-host). Keep `VIDEO_SLOTS=1` for this isolated current AVD agent. Preserve API and agent token values privately. Host URL is a trusted HTTPS origin, not a path or credential-bearing URL.
4. For existing Vercel frontend deployment, generate the exact configuration **locally before deploying**:
   ```bash
   node scripts/configure-static-host.mjs https://YOUR-EXISTING-API https://YOUR-EXISTING-ANDROID-HOST wss://YOUR-EXISTING-SIP-HOST
   ```
   Replace each placeholder. This writes local `vercel.json` and `public/runtime-config.js`, only with public endpoints. Set backend `ALLOWED_ORIGINS` to the exact Vercel frontend origin and agent `DYSCO_PUBLIC_ORIGIN` to that same frontend origin. If serving UI directly from Node, leave the bundled default same-origin runtime config alone. Do not publish a credential-bearing URL or allow arbitrary origins.
5. On the existing Vast/Android host, use the updated agent and its helper modules (`src/video-agent.mjs`, `src/video-ws.mjs`, `src/cloud-android.mjs`). Review the host's actual vendor APK directory. The new agent accepts `org.telegram.messenger.apk` or `telegram.apk`, for example. Only vendor-sourced genuine APKs; normal permissions, account checks and platform rules apply. Split APKs and Play-only apps may require vendor-supported installation.
6. Start the host once manually for acceptance testing. Configure its supported genuine camera method; the agent's built-in `VIDEO_PHYSICAL_HOST_CAMERA` setting is a directly attached host camera, not browser-to-host webcam forwarding. Do not use the old identity replacement or verification tooling. The agent must provide a real remote camera pathway suitable for the user's own camera, and the calling app must see the camera through normal Android permissions. If your current host already has a supported genuine passthrough capability, provide its redacted configuration/interface for integration. If not, video calling cannot yet be certified on this architecture.
7. Verify the cloud meter separately. Leave `VIDEO_CALL_METER_TOKEN` unset during free testing. A trusted, independently authenticated call event adapter is required to report cumulative actual connected VIDEO seconds. Do not infer duration from screen streaming, GPU power, microphone, camera usage, a ringing UI, or manual button timestamps. No universal third-party adapter is implemented. Do not advertise automatic paid video service until this is solved and tested.

## Read-only host diagnostics requested from owner

On the existing host, from the updated repo:

```bash
bash scripts/cloud-host-diagnostics.sh
```

Share the output. It intentionally avoids environment dumps, account data, camera images, keys, and tokens. If available, share a short **manually redacted** agent log from startup through an outgoing test call failure. Remove bearer/session tokens, query strings, account names, phone numbers, and contact information. Also share the operator's current genuine camera passthrough specification (product or interface and how it requests local-user consent), and whether Telegram mobile WebView or browser is used. This is needed to complete the live integration, not to rebuild the app.

## Outgoing video-call acceptance (one consenting test account and recipient)

Each native app needs an independent pass. Use a second consenting test device/account and normal app controls. No calls to unsuspecting third parties.

| Platform | Test | Live result |
|---|---|---|
| Telegram Android | Login normally, select consenting contact, initiate video call | NOT RUN |
| WhatsApp | Login normally, select consenting contact, initiate video call | NOT RUN |
| Signal | Login normally, select consenting contact, initiate video call | NOT RUN |
| Google Meet | Start a test call/meeting and verify both directions | NOT RUN |
| Zoom | Start a test meeting and verify both directions | NOT RUN |
| Discord | Supported direct call or test channel; verify both directions | NOT RUN |
| Microsoft Teams | Start a supported test call/meeting | NOT RUN |
| Instagram | Start supported video call from test account | NOT RUN |
| Browser/Telegram Web | Check supported browser feature and genuine media permissions | NOT RUN |

For **each app** record device/Android version, app version, whether app installation and login succeed, remote screen/touch response in portrait and landscape, normal camera/mic permissions, outgoing ringing, actual connection, two-way audio, remote recipient seeing the user's genuine camera, user seeing recipient video, hangup on both ends, reconnect and cleanup. Verify camera/mic permission denial, network loss, no cross-account screen access, and no warm/ring/idle billing. For real metered release, use legitimate actual connected-call events and check a 12-second call, duplicate event, and interrupted event behavior. If a vendor does not support the AVD/device/region or does not expose verified call events, record the limitation; do not bypass their device/account checks.

## Tests and known limitations

**Final test counts: 45 JavaScript files passed syntax checks, frontend bundle built, and 39/39 local tests passed. Full suite: 39 passed, 20 blocked by connection refusal on the disposable local PostgreSQL database.** See docs/FULL_AUDIT_LOCAL_TESTS.txt and docs/FULL_AUDIT_INTEGRATION_TESTS.txt. Full audit includes source syntax, browser bundle build, existing rate/IPN/crypto/adaptor tests, simulated HTTP admin and tenancy boundaries, the mocked Android process/ADB/FFmpeg lifecycle, authenticated screen/input/status, verified-second arithmetic, origin generator, and raw media transport tests. These are local/mock tests, not real carrier, payment, or Android-call tests. The integration tests cannot reach PostgreSQL in this workspace; each DB-dependent test stopped at the refused local DB connection. No ADB/emulator/GPU access is available here. Do not treat the results as production certification.

Do not auto-launch or provision external infrastructure using live credentials. Wait for host acceptance results. Maintain the user's existing project, user accounts, and NOWPayments provider.
