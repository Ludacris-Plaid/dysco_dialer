# Cloud Android video calls runbook

## What you rent
- GPU host: 1x RTX 4090 24GB or RTX 3090 24GB (minimum 12GB for 1 session; 24GB for 2–4 slots)
- CPU/RAM: 8+ vCPU, 32GB RAM, 100GB disk
- Must expose `/dev/kvm` and VMX/SVM nested virtualization (AVD needs KVM)
- Ubuntu 22.04/24.04, static/public IP, open inbound only the agent port (e.g. 8800/tcp) or put behind TLS reverse proxy
- Reference vast.ai 2026 on-demand: RTX 3090 ~$0.14–0.25/hr (median ~$0.19–0.22), RTX 4090 ~$0.25–0.53/hr (median ~$0.48–0.53), RTX 5090 ~$0.33–0.63/hr. Per-second billing.

## Host setup
1. `sudo bash scripts/video-host-setup.sh`
2. Verify: `emulator -list-avds` shows `dysco`; `ls /dev/video10..13`; `ls /dev/snd`
3. Set `/etc/modprobe.d/dysco.conf`:
   - `options v4l2loopback video_nr=10,11,12,13 card_label="DyscoCam-1,DyscoCam-2,DyscoCam-3,DyscoCam-4" exclusive_caps=1`
   - `options snd-aloop enable=1 index=0 pcm_substreams=4` (or configure PipeWire loopback)
4. Audio routing (ALSA loopback example):
   - emulator output card: `QEMU_AUDIO_DRV=alsa`, `QEMU_ALSA_DAC_DEV=plughw:Loopback,1,0`? (ALSA loopback device names differ; map the capture side to `VIDEO_AUDIO_OUT_DEV` and playback side to `VIDEO_AUDIO_IN_DEV`)
   - `VIDEO_AUDIO_IN_DEV=plughw:Loopback,0,0` (host writes browser mic → emulator mic)
   - `VIDEO_AUDIO_OUT_DEV=plughw:Loopback,1,1` (emulator output → host reads → browser)
5. DeepFaceLive / lab: run the face swap process and stream intermediate JPEG frames to
   `POST {agent}/camera/{sessionId}?token={stream_token}` or WS `/camera/{sessionId}?token=...` with binary JPEG
   at 20-30fps. Host pipes frames into `/dev/video{10+slot-1}` and Android sees a normal webcam.
   A testcard is fed automatically when `VIDEO_CAMERA_TEST != false`.
6. Voice cloning (RVC v2) on the same GPU: feed browser PCM through RVC before writing to emulator mic.
   Current agent writes raw browser PCM with browser Voice FX applied; wire RVC into `setupAudio()` player stream as next step.

## Agent start
```
cd /opt/dysco-dialer
VIDEO_AGENT_TOKEN=<same as app>
DYSCO_API_BASE=https://148.116.71.38.nip.io
VIDEO_AGENT_BIND=0.0.0.0
VIDEO_AGENT_PORT=8800
VIDEO_SLOTS=2
VIDEO_PROFILE_DIR=/var/lib/dysco/profiles
node src/video-agent.mjs
```
Open firewall 8800/tcp. API `.env` needs:
```
VIDEO_ENABLED=true
VIDEO_HOST_URL=http://<gpu-ip>:8800
VIDEO_AGENT_TOKEN=<secret>
VIDEO_PRICE_MILLI_PER_MIN=200000
```

## Session flow
1. Mini App Video tab → `POST /api/video/sessions` (needs 1 min balance) → session state `allocating`.
2. Agent claims (every 2s), boots AVD in slot with per-tenant data image, adb wait boot, sets pairing state.
3. Mini App shows MJPEG stream (`/stream/:id?token=`) with touch overlay, Back/Home/Recents, audio button.
4. User scans Telegram QR in the stream, taps "Linked, continue" → state `ready`.
5. Agent feeds Android screen + forwards touch and audio. DeepFaceLive frames go to `/camera/:id`.
6. End → server settles `min(max_seconds, elapsed)` at `VIDEO_PRICE_MILLI_PER_MIN` (min 1 minute), ledger `video:<id>`, slot killed and AVD profile wiped (or retained).
7. If elapsed hits `max_seconds`, next heartbeat marks ended and the agent releases the slot.

## Smoke test checklist
- `curl /health` shows mode avd slots []
- start session from Mini App → state reaches pairing within 20s
- MJPEG stream visible in Mini App, touch taps land in Android
- audio button connects and plays both ways
- POST a JPEG to `/camera/:id?token=` updates cameraFrames and v4l2loopback
- end session: wallet debited, receipt shows charge, container killed

## Voice cloning (RVC v2 / Seed-VC)

The agent pipes browser mic PCM through an external converter when a session has
a voice model. Set on the GPU host:

```
VOICE_CONVERT_CMD=python3 /opt/dysco/voice/rvc_stream.py --model {model}
```

`{model}` is replaced with the voice model's `ref` from `voice_models`.
Contract: process reads raw PCM16 48 kHz mono on stdin and writes converted
PCM16 48 kHz mono to stdout. Anything that speaks that contract works:
w-okada VCClient wrapper, RVC v2 + RMVPE script, Seed-VC streaming worker, or
your lab. Browser Voice FX (semitones/gain/clarity) still runs before the
converter. Recommended: 10–30 min clean reference audio per voice, RVC v2
300–500 epochs, 40 ms chunks, RMVPE F0, RTX 3060+/4070+ for 55–150 ms total.

Admin creates models: `POST /api/admin/video/voices {label, engine, ref, tenantId}`.
