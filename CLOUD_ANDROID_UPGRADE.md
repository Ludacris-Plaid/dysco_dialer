> **Follow-up:** see [FULL_AUDIT_AND_LIVE_ACCEPTANCE.md](FULL_AUDIT_AND_LIVE_ACCEPTANCE.md) for the newer host identity and Vercel config requirements and acceptance checklist.

# Dysco cloud Android repair — developer assembly and deployment

## What changed

This patch uses the existing app's cloud Android architecture: AVD, ADB, agent queue, MJPEG screen transport and touch controls. It does not implement Dysco-to-Dysco calls. Users launch the real third-party app and sign in themselves.

- The API claims a queued Android lease atomically using row locking; the updated agent must announce the remote Android protocol.
- The agent sends heartbeat updates during boot and only reports READY after the official app opens and the first Android screen frame arrives.
- Boot failure, a missing official app, screen loss, stale agent, or expired lease releases the session rather than leaving an indefinite spinner.
- The host supports one active Android lease. A dedicated AVD is wiped on each launch and snapshots are disabled. This intentionally favors account isolation over persistent login; users may need to log in again. Do not reuse the AVD for unrelated workloads.
- Browser touch and keyboard, back/home/recents, reconnect and end controls retain the existing shell. Cross-origin input is limited to the configured Dysco origin; screen/input/audio require the individual lease token.
- A genuine host audio bridge can be configured and browser microphone audio is not voice transformed. Camera is off by default; only a directly attached genuine host camera can be selected. No simulated camera, identity substitution, or verification automation is in the repaired remote Android path.
- The single configured HTTPS host is used; this is not a horizontally scaled multi-host scheduler.
- Existing PSTN voice billing remains USD $0.50/min equivalent, measured per connected second. The existing separate cloud-video rate (default 200000 milli-DTK/min) is not changed.

## Billing contract: no charge for Android uptime

Allocation, warming, booting, installing, signing in, idle, ringing, and connecting the audio channel are not billable. The old implementation charged started minutes from the instant the host claimed the lease. That is removed.

`started_at` now represents the remote screen becoming available, NOT a third-party video call starting. `verified_call_seconds` is a separate cumulative connected-video counter. The end-of-session charge is ceil(verified connected seconds × rate / 60) in the smallest wallet unit, capped to the session limit and unreserved wallet balance. There is no started-minute minimum. Retrying an end request will not double-debit. Administrative GPU leases still have time limits to avoid leaving instances running indefinitely.

**IMPORTANT:** Telegram, WhatsApp, Signal, Meet, Zoom and the other Android apps do not provide a single supported shared call-status API to Dysco. No real provider event adapter or local-user camera passthrough was available to validate in this workspace. The new agent intentionally never reports connected-call seconds based on boot, screen activity, audio capture or elapsed time. Therefore sessions with no verified call events are unmetered (zero charge). Do not sell this as automatic paid video calling until a compliant, trusted call event provider and genuine camera transport are available and tested. The host does not prevent an unmetered third-party call or immediately disconnect a call when a wallet empties.

Optional future trusted provider contract:
- POST `/api/video/meter/connected-seconds`
- Authorization: Bearer <VIDEO_CALL_METER_TOKEN> (separate from agent token; server-side only).
- JSON: `{"sessionId":"<session UUID>","connectedSeconds":12}`
- Send cumulative actual connected VIDEO seconds from a verified provider, including final progress before closing a lease. Not ring duration, call attempt duration, emulator duration, or audio-device use. A repeat of the same total is idempotent; the API rejects backward counts, non-integers, counts above elapsed ready time or the cap, and reports for sessions that aren't ready.
- This is an integration interface, not an implemented Telegram or WhatsApp adapter. Keep the key unset until a real supported adapter is deployed.

## Upgrade order (existing deployment)

1. Back up the DB and stop new cloud Android sessions. Stop the old Android agent and any previous camera/face-engine services associated with its deployment. Remove stale emulators/containers only after you confirm they do not belong to active users. Preserve your existing private environment and SIP/NOWPayments credentials; no credentials are included in this archive.
2. Deploy the Node API from this bundle. Apply the included database migration (the existing `npm start` migrator handles it); migration 202612270021_cloud_android_meter adds separate lease and verified-call fields and closes previously unresolved Android sessions without additional debit. It does not refund already settled historical charges. Existing voice rates and wallet ledger are retained.
3. Use a dedicated KVM-capable Linux host or VM with virtualization support, Android SDK/emulator, adb, ffmpeg and Node 22.13+. Provision a clean Android AVD called dysco (or set VIDEO_AVD_NAME). It must not contain a prior customer's userdata. Use legitimate vendor-provided Android packages, for example org.telegram.messenger.apk; the agent only installs the selected supported package from VIDEO_APK_DIR if missing. Split APKs, apps requiring a physical device, app account checks, and Play-only distribution may require a supported provider/device. Do not bypass them.
4. Put the new src/video-agent.mjs, src/video-ws.mjs and src/cloud-android.mjs on the host. Set the same strong VIDEO_AGENT_TOKEN on the API and agent. Set DYSCO_API_BASE to the Dysco API origin; DYSCO_PUBLIC_ORIGIN to the exact frontend origin. Set VIDEO_HOST_NAME to a unique stable host identifier, VIDEO_SLOTS=1, VIDEO_AGENT_BIND=127.0.0.1. Run scripts/video-host-setup.sh for preflight, then node src/video-agent.mjs under a dedicated service account. Configure a service manager to restart it. Do not run the retired face engine, virtual camera or device-masking workflows for this remote service.
5. Configure a separate DNS name with valid TLS, reverse-proxy it to localhost:8800 using deploy/Caddyfile.android.example or equivalent. Disable request logs that contain lease tokens. Do not expose ADB, emulator console, or raw agent port publicly. The web app requires HTTPS (loopback HTTP is only allowed for local development). Confirm agent /health returns ok.
6. Set API VIDEO_ENABLED=true, VIDEO_HOST_URL=https://your-android-host.example.com and VIDEO_AGENT_TOKEN. Leave VIDEO_CALL_METER_TOKEN unset for free testing. Restart API. If using Vast, start the configured host from admin and verify the agent is registered; Vast power state alone does not indicate readiness. The idle manager will not stop the GPU during an active lease.
7. Test remote screen and touch first with the Cloud Android selector. After session end, confirm the slot is released. Reconnect with another test account to check data isolation. Then verify each app's normal login, device compatibility, call recipient, permission flow, and genuine audio/camera support on your host. Directly attached genuine camera requires a supported webcam and VIDEO_PHYSICAL_HOST_CAMERA=webcam0 (or its actual device). This is NOT remote browser webcam forwarding. For that, use a provider's supported genuine device passthrough with explicit permission and verify it independently before launch.
8. Add trusted billing adapter integration only after real connection/termination events are available; verify a 12-second connected call, long ring, idle/warm time and multi-call lease. Confirm receipt in wallet, duplicate event handling, and lost-event behavior. The current code is a safe foundation, not a certified prepaid/reservation system for external video apps.

## QA / tests

Run `npm ci` then `npm run check:local`. Includes unit tests for zero charge without call events, per-second charge and cap, secure host, app catalogue, a simulated cloud host handshake/screen/touch lifecycle, and existing voice/payment tests. Actual Android, GPU, Telegram and crypto providers are not exercised by these tests.

For PostgreSQL integration: start the disposable local test database (see deploy/docker-compose.test.yml) and run `npm test`. Never use a production database. tests/video.test.mjs covers atomic claim, tenant isolation, zero charge for warm/idle, provider token separation, actual reported seconds and idempotent settlement. This workspace lacks PostgreSQL and Docker, so this integration suite was not run here. No live GPU host was connected; the updated code must still be deployed and tested with real hardware and services.

Relevant files: src/cloud-android.mjs, src/video-agent.mjs, src/app.mjs, src/repository.mjs, src/config.mjs, public/ghost/app.js, supabase/migrations/202612270021_cloud_android_meter.sql, tests/cloud-android.test.mjs, tests/cloud-agent.test.mjs, tests/video.test.mjs.
