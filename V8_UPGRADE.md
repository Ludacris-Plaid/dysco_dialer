# Dysco V8 • staging guide

Base: carrier-audio V6 (2). Reference: December 18, e64dbe0. V8 preserves V6's UI, registration checks, event processing, recovery, wallet, billing, Android and payment code. No V7 source was supplied. No new migrations. Previous audit reports refer to older builds.

## What changed

- The FreeSWITCH internal and external SIP profile templates and core switch template match e64dbe0 byte for byte. The internal profile prefers OPUS,PCMU,PCMA and the carrier profile PCMA,PCMU,OPUS. Retain V6's authenticated TURN requirement and configurable ICE access rules. The original 30-second originate and 60-second stale setup limits already matched V6.
- public/media-lifecycle.js requests 48 kHz, 16-bit mono and 20 ms ideal latency with echo cancellation, automatic gain and noise suppression. Unsupported constraints get a simpler retry. Permission denial does not trigger another prompt. Supported audio receivers request a 200 ms jitter buffer. Device results can differ.
- public/ghost/app.js and public/audio-v8.js clone microphone input for SIP negotiation. V6's emergency microphone replacement remains direct. Playback uses the audio element first and tries Web Audio after rejection. The fallback silences the element, respects hold and avoids switching a selected headset to speakers. Use Enable sound if the device blocks playback.
- No older secrets, historical third-party relay accounts, TLS files, server data or node_modules are packaged. Do not copy old secrets into the frontend.

## Deployment

1. Back up the active code, database, private environment, certificates and installed FreeSWITCH configuration. Stage V8 separately with Node 22.13+ and a disposable database. Review all existing migrations before startup. Never run npm test against a live DB.
2. Run npm ci and npm run check:local. For the full suite use a disposable PostgreSQL database with a local TEST_DATABASE_URL ending in _test. Tests drop the public schema.
3. Follow MEDIA_SETUP.md for TURN, PUBLIC_IP, WSS, split-host policies and firewall checks. A STUN-only configuration will fail V8 production validation. Use the actual media host address. Preserve private ESL and XML access and authorized carrier accounts. Before public rollout enforce verified outgoing numbers on the server. The inherited V6 caller identity field is not an ownership check.
4. From the staged project run the following with your private staging environment. Never render directly over the installed configuration.

    umask 077
    node --env-file=.env scripts/render-freeswitch.mjs ../v8-fs-staging

5. Compare the generated profiles to the installed profiles. Merge codec preferences while preserving host-specific networking, certificates, modules, logging, recordings and gateway secrets. Confirm expected gateways are present. Drain calls before activating profiles. Ship the frontend and backend together, including public/audio-v8.js. Reopen the Mini App.
6. Use consenting testers and an authorized number. Confirm a carrier INVITE and response, recipient ringing, negotiated codecs on both legs, two different phrases heard in each direction, packet counters, hold, mute, speaker selection, recovery after backgrounding and hangup. Repeat on cellular and Wi-Fi. Check zero charge on cancellation and verify connected duration against carrier records. No SIP response alone proves audible speech. If no INVITE leaves the switch, investigate registration and origination first.
7. If verification fails, drain calls, restore the prior code and installed profiles together, then repeat the checks. Preserve the current wallet and ledger. Do not reset production data.

## Verification

112 automated tests passed on Node 24 with an isolated local PostgreSQL instance, including five V8 checks. The 88-test local subset passed. 17 XML files rendered with synthetic settings and parsed. No live SIPUP, Telegram device, TURN, GPU or payment tests were performed.
