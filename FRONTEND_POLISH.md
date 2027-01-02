# Dysco — responsive frontend, international dialing and in-app guide

## What changed

This update builds on the complete maintenance archive. The existing purple
mark, wordmark, Ghost and Classic palettes, footer destinations, owner-only
admin navigation and service architecture remain in place.

- Shared viewport CSS uses Telegram's documented stable viewport height and
  safe-area variables, with ordinary browser fallbacks. Source:
  https://core.telegram.org/bots/webapps
- Ghost Dialer uses container-height-aware spacing, a minimum keypad target
  height of 44 CSS pixels and independently scrollable content. Header and
  footer remain available. Short windows or landscape may require scrolling
  inside the dialer rather than clipping or shrinking keys excessively.
- Subtle panel borders, key depth, button press feedback, responsive nav labels,
  focus rings, wrapping, dialog and toast insets, and reduced-motion styling.
- Existing Classic skin retains its color palette and content.
- Both skins prefill the **destination** with +1. A normal ten-digit
  North American entry displays as +1 202-555-0148. Backspace removes the
  prefix; a subsequent digit starts a new international draft. International
  destinations retain their explicit country code and do not get converted to
  +1 based on number length. The API receives the unformatted +digits value.
  +1 destinations must include ten national digits; other international
  numbers retain the existing 7–15 digit validation range. Unsupported
  keypad symbols are not added as digits. Saved destinations, redial and
  contact selection preserve their full international code.
- Profile now contains Instructions & user guide. Seven animated chapters
  explain getting started, dialing, wallet, active calls, Cloud Android,
  activity, and troubleshooting. Admin receives a conditional eighth
  chapter. The modal has chapter navigation, a progress indicator, previous/
  next/close controls, scrollable content, reduced-motion support and native
  keyboard focus handling. Guide content is local-only; it never performs
  state-changing actions.
- The guide accurately distinguishes the existing intended cloud Android flow
  from the unverified host camera and native-call meter; it does not certify
  third-party calls as working.

No backend, migration, payment policy, actual voice rate, or cloud host/media
implementation changed in this release. Live configuration was not read.

## Offline preview

Open the separately supplied self-contained HTML in a modern browser (no
server or Telegram login needed). It contains the actual dialer template and
stylesheet stack, original purple logo and local font fallbacks; demo data
is fictitious. Switch among eight viewport sizes or simulate safe areas.
Test the destination keypad and the new guide. Reset number returns the field
to +1. Call/payment actions are disabled; this is not a connected demo.

Regenerate: `node scripts/make-dialer-preview.mjs dysco-dialer-preview.html`.
The external Google display fonts are not downloaded in the offline demo;
embedded existing local fallback fonts are used.

## Validation

- `npm run check:local`: 51 JavaScript files passed syntax checking; bundle
  build succeeded; 53/53 local tests passed (6 new frontend tests).
- Standalone preview HTML was structurally validated: its actual destination
  is formatted, all keypad controls are present, call button disabled, guide
  included, assets embedded, and both inline scripts pass Node syntax checks.
- Browser rendering and pixel/layout verification could not run in this
  execution environment: the installed Chromium wrapper lacked its browser
  binary and the separate browser could not reach the local preview server.
  The HTML preview and layout verification script are provided for the next
  environment. Do not interpret the local code tests as verified device screenshots.

## Mobile acceptance testing

With a local Chromium installed and Python Playwright available:

```sh
python scripts/test-frontend-viewport.py
# or point to the installed Chromium:
CHROMIUM_EXECUTABLE=/usr/bin/chromium python scripts/test-frontend-viewport.py
```

The test serves only the public directory on loopback and intercepts all
network requests. It uses synthetic fixtures and rejects non-auth mutation
requests. It tests 320×480, 320×568, 360×640, 375×667, 390×740, 414×820,
430×932, 844×390, and a reduced Telegram stable-height case with safe areas.
It checks footer placement, key sizes, scroll reachability, guide navigation,
formatted numbers and owner-only admin appearance. It writes screenshots and
measurements to viewport-test-output. The script is syntax-checked but has
not run end-to-end in this workspace.

On real iOS and Android Telegram, test collapsed and expanded Mini App states,
on-screen keyboards, a notch/home indicator, rotating the phone, and
the dialer's active call screen. Confirm opening and closing the guide,
editing +1 to an international prefix, redialing saved contacts and
switching tabs. Verify that the UI stays accessible, including when the
viewport is too short to fit everything simultaneously.

Database-dependent tests and live native video acceptance remain as documented
in MAINTENANCE_REVIEW.md and FULL_AUDIT_AND_LIVE_ACCEPTANCE.md.
