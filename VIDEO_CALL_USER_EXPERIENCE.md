# Dysco — outgoing video call user experience

## Brand update
The customer's uploaded emblem is now the top-left header mark in both Ghost and Classic views. The original WebP is copied without modifying its artwork; a CSS violet-purple treatment preserves the gradient and blends the black background with the app's dark theme. Ghost retains the existing Dysco Dialer wordmark; Classic retains its existing header text. Existing navigation, dialer symbols, other icons and billing are unchanged.

## Intended user journey (Ghost / main Telegram Mini App)

1. **Open Dysco.** The user opens the Telegram Mini App, sees their wallet credit and the default number dialer. Voice calling remains a separate service. Switch the mode from Voice to Cloud Android. The administrator-only tab remains visible only to the owner.
2. **Select the native app.** Choose Telegram, WhatsApp, Signal, Discord, Google Meet, Zoom, Microsoft Teams, Instagram, or the supported browser option. The user calls using their own account in the native app. No Dysco-to-Dysco calls.
3. **Launch the cloud device.** Tap Launch [app]. The dialer is replaced by the remote Android session view. The existing flow shows queued, booting, and ready states. Use a clear purple loading indicator in a future visual iteration if desired; the current UI gives status messages. No charges for GPU warm-up, Android boot, installation, login, waiting or ringing. If the host fails, surface a reason and allow the user to reconnect or end the session.
4. **Use Android.** When the first screen frame is received the state changes to READY, which means the Android device is ready, *not* that a call has connected. The real Android app is visible in the Dysco screen. The user signs into their own account if prompted and browses contacts/meetings. Back, Home, Apps, Type, Audio, Reconnect and End are cloud session controls. The user can tap the native controls, reconnect the screen, and enter text into the focused field.
5. **Make an outgoing video call.** In Telegram/WhatsApp/etc., select the contact and press the native video-call button, or start/join a meeting in the meeting app. Normal Android application permissions and explicit genuine user media consent apply. The user should see the recipient's video and hear them inside the native app, and the recipient should see/hear the user's genuine camera and microphone. This is the acceptance target; genuine remote user camera passthrough and each platform's native two-way video are still pending live host verification.
6. **Connected call experience.** The Android app, not Dysco's phone-number dialer, displays the actual video call. Dysco can show its own remote-device status and verified connected duration when available; a trusted provider event integration is needed to accurately distinguish connected video from ringing or idle. The UI must not label Android READY as a connected call. Current audio control requires a user gesture, explicit microphone permission, and a configured host audio bridge.
7. **Hang up or keep using Android.** End the call from the native app. The user can remain in the Android session to contact another consenting person without being charged for idle time. Tap Dysco's End button to release the cloud device. The receipt shows verified connected time and settled cost. A closed/wiped lease may require re-login next time.

## Example of intended call-only billing

| Event | Duration | Billable? |
|---|---:|---|
| GPU and Android startup | 45s | No |
| User signs into Telegram | 38s | No |
| Outgoing call rings | 12s | No |
| Actual connected video call (verified) | 47s | Yes |
| User returns to contacts | 20s | No |

Only 47 seconds are billable, calculated from the configured cloud video rate; the earlier USD $0.50/min standard telephone voice rate is a separate price. No one-minute minimum. In this build, absent verified connected-call events, the cloud service is unmetered (zero charge).

## Current implementation versus acceptance target

The existing remote Android queue, screen, controls, microphone bridge, independent metering interface and logo change are implemented. No live Vast Android device was supplied in this workspace, so genuine remote camera passthrough, native two-way calls and verified call event integrations remain unverified. The app will not reliably distinguish a native dialing/ringing/connected call until supported call-state events are integrated. Do not describe the mock or remote device uptime as a real video call. Classic is the legacy telephone-oriented layout; the advanced Cloud Android launch experience is in Ghost.

See FULL_AUDIT_AND_LIVE_ACCEPTANCE.md for the deployment and platform test checklist. Keep using the current Vast host. Run scripts/cloud-host-diagnostics.sh on that host and share redacted output for live integration.
