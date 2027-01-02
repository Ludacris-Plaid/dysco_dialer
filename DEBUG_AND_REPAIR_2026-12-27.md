# Dysco Dialer — audio, connection and application debugging update

Date: 2026-12-27. Original project and branding retained. This is repaired source, not a deployed service.

## V5 call setup and single interface

Deploy the updated server and replace the web assets together. Keep your production secrets outside the public folder and retain site-specific API and WSS configuration. See docs/OPERATIONS.md for split hosting. The only interface is the Command Center. Old bookmarks resolve to the same page. Earlier version notes below are historical.

SIP registration can start as soon as valid numbers are entered. Microphone access still waits for Call. Setup overlaps microphone and SIP readiness, then submits one reservation. The server wakes the local worker on reservation. A running FreeSWITCH worker can prepare up to four distinct devices concurrently, one setup per device within that process. Existing job claims, lease checks and event checks remain in effect.

Expand Call setup timing during a live call. Times are cumulative from pressing Call. Mic and SIP overlap. Reserved marks the API response, Invite the incoming browser leg, and Browser answered the browser SIP session. Ringing and Connected are observed on status polls and may be delayed or skipped. Browser answered does not indicate remote pickup or prove two-way audio. The server logs preparationMs including caller ID setup and switchSubmitMs for the FreeSWITCH submission. No live carrier latency was measured.

## V4 carrier and audio review

Hangup now detaches the remote audio and stops local capture before asynchronous SIP teardown. Both interfaces send the end request without waiting for the SIP response. Ghost submits the optional receipt in the background. Late invitations are rejected during hangup and after media failure. A call that enters the ending or review state releases media on the next successful status poll.

The worker pauses new dialing during a FreeSWITCH event outage while continuing stale call recovery. A bridge without a remote leg no longer starts the timer. Concurrent answer and bridge events share an atomic database state transition to schedule the duration limit only once. If scheduling fails, the worker requests hangup. The browser leg ending no longer cancels the remote duration limit prematurely.

Billing decision for operators to verify. If the remote duration for a connected call is missing or malformed, this version uses the existing operator review workflow. It keeps the reservation in place and blocks another call for that user until reconciliation. This avoids estimating a charge from elapsed time during recovery. Ensure operator access to carrier records and the existing review controls before rollout.

Regression coverage includes concurrent carrier events with PostgreSQL, late progress and hangup for unrelated legs, malformed billsec, event stream downtime, a failed scheduled limit, and browser playback detachment. Live carrier media and real devices remain unverified.

## V3 carrier and audio repairs

The event socket now sends background originate commands directly with bgapi. Previous builds prefixed the command with api. Foreground status and hangup queries retain the api prefix. The client checks the job acknowledgment and reads the plain event body separately from the encoded job arguments. A confirmed origination rejection releases the matching unanswered reservation. A database lock and matching call and browser-leg identifiers guard against stale failures. Timeouts remain ambiguous and do not trigger automatic redial.

A FreeSWITCH event subscription is required for new live requests. The gateway check runs on subscription and every 15 seconds. It requires a REGED state without a DOWN status for the registration-based gateways bundled with this project. Static trunks without registration require a different health policy.

Both browser clients check for media failures already present at session setup, refresh playback after remote track unmute and renegotiation, and release listeners after teardown. Ghost lets the browser adapt its jitter buffer and attempts to restore the system default when a selected output vanishes. Device listing and output switching depend on WebView support. Ringback starts after microphone and registration preflight.

Use the updated backend and web assets together. No new migration is needed for this revision. Tests used a local TCP simulation of FreeSWITCH and isolated PostgreSQL 16.16. A real SIPUP call and end-to-end microphone and speaker quality remain unverified.

Reference for command and event framing: https://developer.signalwire.com/freeswitch/integration/event-socket/

## Database verification update

The full suite passed 101 of 101 tests against a fresh local PostgreSQL 16.16 instance. The local subset passed 77 of 77 and is included in the full count. All 57 JavaScript syntax checks and the client build passed. Real service providers were simulated. These results supersede older reports showing PostgreSQL connection failures.

Each tab sends its own registered SIP username with each call. The database checks that it belongs to the authenticated user and is still valid. Previously another tab could register more recently and receive the first tab’s call. Older clients retain the original latest-registration fallback. Update the API and client together. A new database regression covers multiple identities, expiry and account isolation. The browser checks the credential lifetime before the next call and renews within two minutes of expiry.

## What changed

| Area | Repair |
|---|---|
| Both browser interfaces | A shared microphone lifecycle checks permissions and live tracks before submitting a call, shares pending capture, stops late captures after cancellation, and releases microphone resources on termination or failed setup. Ringback starts immediately and stops on start failure. |
| Remote audio | Keep an existing MediaStream when the receiving tracks have not changed. Ghost no longer plays the same remote audio through both a native element and a Web Audio output graph. Native playback is now the single path; the UI asks for a tap if autoplay is blocked. Output routing remains browser-dependent. |
| SIP | Check the actual transport connection before reusing registration. Dispose stale idle agents; detect disconnects and registration rejection; remove completed registration listeners. Reject invitations outside an active/pending call. |
| WebRTC | Detect failed ICE or a sustained disconnected state; release local media and request backend termination rather than silently leaving a dead connection running. No automatic redial. |
| Call lifecycle | Nonoverlapping, call-ID-scoped polls with timeouts. Reject stale responses, stop local audio even if the end API fails, and retain backend authority for call completion and billing. |
| Voice FX | Prevent stale asynchronous worklets attaching after hangup, close failed contexts, preserve mute/hold on track replacement, and correct pitch-shifter delay slope for negative/positive semitones. |
| Cloud Android | Microphone testing is cancelled on navigation or call start. Device/process failure and stalled audio are surfaced; stop audio when the lease changes or ends; reconnect is available from the established UI. Bound browser/host transmit queues. WebSocket ping/pong cleans half-open sockets. |
| FreeSWITCH ESL | Persistent framed input prevents lost buffered replies; validate greeting and response type; support command/reply bodies; bound receive buffers; cancel obsolete reconnect timers; back off failed event subscriptions. |
| Backend call worker | Persist A-leg UUID before origination, prevent late origination from restoring a connected/ending state, stop automatic retries when a live originate outcome is ambiguous, keep call events in order, deduplicate events, and require both known legs to acknowledge termination. |
| Configuration | Reject invalid ICE or SIP WebSocket endpoints. Default ICE uses public STUN only, rather than depending on unverified public TURN credentials. Existing configured authenticated TURN is preserved. |
| Android Lens diagnostic | Stop capture and loopback on pause, destruction and mode switch; handle AudioRecord read errors; release playback even on exception. Source-only change; not compiled in this environment. |
| Other app functionality | Existing mocked HTTP, auth/tenancy, payments, pricing, wallet rounding, admin, cloud scheduling, and deployment configuration tests run unchanged. No schema migration, pricing change, or provider replacement was introduced. |

## How to verify

1. Back up the existing database and preserve secrets in your own environment. Keep the original ZIP as a rollback.
2. Extract into a separate directory; run `npm ci`, then `npm run check:local` (Node >=22.13).
3. On an isolated development machine, bring up the disposable database using `deploy/docker-compose.test.yml` and execute `npm test` with the disposable database URL. These tests reset the test schema; **never** point them at production.
4. Review `.env.example` and use your existing validated WSS and carrier settings. On restricted networks configure an authenticated TURN relay in `ICE_SERVERS_JSON`. Check that the FreeSWITCH external RTP address, UDP RTP ports, DTLS/TLS certificates and SIP WebSocket proxy match your actual deployment.
5. If using split-host static deployment, run `node scripts/configure-static-host.mjs https://YOUR-API https://YOUR-ANDROID wss://YOUR-SIP` with your actual public origins. Set exact matching backend/agent allowed origins. Do not put secrets in the static configuration.
6. Restart the app and Android agent from the repaired source when ready. No production deployment was attempted here.

## Live verification still required

- Make a call from the Command Center to a consenting test recipient: verify ringback, actual two-way audio, mute/hold, DTMF, speaker selection, clean hangup and a second call.
- Test denial of microphone permission, unplugging the microphone, briefly disconnecting network, reconnecting, and ending while ringing. Confirm no duplicate carrier calls and no ongoing local microphone capture after cancellation.
- Test on Wi-Fi and cellular with actual STUN/TURN configuration, check ICE candidate pair and audio packet counters; verify that media flows in both directions.
- For Cloud Android, check PulseAudio or ALSA physical/virtual routing on the existing host, run `bash scripts/cloud-host-diagnostics.sh`, exercise the official apps and test video/audio with a second consenting device. Genuine browser-camera passthrough is still not implemented by the supplied architecture. The app must not claim verified camera capability until the real host supports it.
- Test Android Lens on an SDK/emulator/device. The native Java source cannot be compiled in this workspace.
- Verify exact billing from live carrier events. Do not enable paid Cloud Android metering without authoritative connected-call events.

## Remaining limitations

The environment has no functioning Chromium executable, FreeSWITCH, ADB, Android SDK, GPU host, physical audio devices or live provider account available to validate. The native-element remote audio decision needs testing in the user's actual Telegram WebView. Live carrier reconnection is not guaranteed; the safer policy for failed ICE is to end the session without automatic redial. No production changes, calls, payments, or purchases were performed. The older face/voice model and preview routes are not part of the supported genuine Cloud Android API and were not reinstated. The source test results in this archive are not a production certification.

See `docs/REPAIR_LOCAL_TESTS.txt` and `docs/REPAIR_FULL_TESTS.txt` for the exact test output.
