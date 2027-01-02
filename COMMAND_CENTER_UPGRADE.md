# Dysco • Command Center upgrade

This release builds on the complete purple-branded frontend-polish archive.
It is a usage-based product: **no paid membership tiers or subscriptions were
added**. The existing standard voice rate is USD $0.50/min, calculated per
connected second with no one-minute minimum, in accordance with the earlier
billing specification. The underlying wallet, payment providers, currencies,
carrier rates, authentication, tenancy, migrations and backend remain unchanged.
Existing internal access roles and account labels are retained.

## Implemented

### IRIS active call interface (Ghost)
- Real microphone amplitude/level, fundamental frequency estimate and
  consecutive pitch change. The animated radial display follows local audio.
- The voice stress analysis section is intentionally descriptive acoustic
  measurement, not a physiological stress/emotion/deception classifier. The
  interface states this explicitly. Values do not establish whether a person
  is stressed or truthful. There is no stress probability or stress score.
- Only the local user's existing microphone is analyzed, using the existing
  call media path; no additional mic permission is requested. Analysis is
  pausable and clears when inactive, muted, held, paused or unavailable.
  Short-lived samples and acoustic measurements are not transmitted to
  the server or saved by this feature. Remote audio is not analyzed.
- Removed simulated numeric readouts from the prior IRIS fallback. Waiting
  states show dashes rather than fake metrics. Idle animation is decorative.
- Actual WebRTC connection telemetry: selected ICE pair RTT, inbound RTP
  packet loss, jitter, received packets and negotiated audio codec. Missing
  values remain unavailable. Network quality is a simple display heuristic,
  not a guaranteed quality rating. Unknown fields are omitted from receipts.
- Connected-second projected cost and authorized time remaining, with an
  animated authorization progress bar. These display existing server
  authorization and ledger rates; they do not replace backend billing.
- A compact return-to-call dock appears when navigating away from an active
  call. Call status polling avoids overlapping requests and stale responses.
- Mobile scrolling fallback, reduced-motion styling, responsive metrics and
  existing end-call controls retained.

### Smart dialer
- Searchable picker for a set of common international dialing codes; the
  existing manual entry supports other country codes.
- Shared-country codes are grouped, e.g. +1 is Canada / US / NANP, rather than
  presenting a false country identification.
- Country selection starts a new destination, with explicit instructions.
- Quick destinations show existing saved contacts and recent destination
  numbers. Selecting a destination does not automatically place a call.
- Prior +1/dash formatting and international backspace behavior retained.

### Wallet and operations
- Wallet shows estimated talk time at the standard voice rate based on
  available prepaid credit. This is not a destination quote.
- Existing owner-only dashboard adds recent pending invoices and current
  cloud host status based on available records, not fictional revenue metrics.
- Cloud Android launch display shows host state and allocation/boot/connect/
  ready stages based on session state. No queue rank is guessed.
- Cloud receipts use actual verified seconds to distinguish a connected call
  from a session that only warmed up, and show the configured rate.
- Existing user guide includes an explanation of IRIS acoustic indicators.
- Classic retains its existing interface; the new command center is in Ghost.

## Still requires deployment integration

The existing Vast/Android host is not accessible here. Genuine user camera
passthrough and native connected-video-call events remain unverified; the
session UI must not be treated as proof of actual video media or metering.
No changes are made to camera identity replacement or legacy caller-ID controls.
No new cloud fleet allocation infrastructure, Telegram outbound notification
service, referral program, new membership products, or profit calculation
based on unavailable provider fees was added. These are not being claimed
as completed features.

The prior host diagnostics and per-platform acceptance checklist remain in
FULL_AUDIT_AND_LIVE_ACCEPTANCE.md. No carrier/crypto payment or real call was
initiated during this work; no live secrets were read.

## Preview and validation

- Open dysco-active-call-preview.html offline for the actual call template
  and CSS. The header labels illustrative call/network numbers as example
  data. IRIS has no live mic in the preview and deliberately displays dashes.
  All call buttons are disabled. No API requests are made.
- The updated dialer preview retains its viewport selector and demo guide.
- Regenerate previews using scripts/make-call-command-preview.mjs and
  scripts/make-dialer-preview.mjs.
- npm run check:local: 56 JavaScript files passed syntax checking, client
  bundle built and 60/60 automated local tests passed. Seven additional tests
  cover measured sine/silence, pitch change, mocked microphone lifecycle and
  cleanup, display-only billing, real network stats selection/missing data,
  country picker and UI integration.
- The same environment still lacks an executable local Chromium and access to
  the live database/Android host. UI previews were structurally validated
  and scripts syntax-checked, not visually certified in an actual WebView.
- Run the existing disposable database suite and browser viewport tests in
  the intended deployment/test environment. Then test a genuine consenting
  call with the local microphone, mute/hold, pausing IRIS, disconnecting the
  network, changing tabs and final receipt settlement. Check the target
  Telegram versions and devices independently.
