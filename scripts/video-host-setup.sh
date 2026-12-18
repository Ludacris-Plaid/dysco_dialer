#!/usr/bin/env bash
# One-time GPU host prep for cloud Android video calls.
# Run as root on the emulator host (KVM capable Linux + GPU).
set -euo pipefail

# 1) virtual camera devices (one per slot, default 2)
modprobe v4l2loopback video_nr=10,11 card_label="DyscoCam-1,DyscoCam-2" exclusive_caps=1 || {
  echo "v4l2loopback missing: apt install v4l2loopback-dkms"; exit 1;
}

# 2) DeepFaceLive / lab frame server -> /dev/video10 feed
#    If your lab writes frames to stdout/stdin, use ffmpeg to push them:
#      ffmpeg -re -i - -f v4l2 -pix_fmt yuv420p /dev/video10
#    If DeepFaceLive exposes MJPEG over HTTP:
#      ffmpeg -re -f mjpeg -i http://127.0.0.1:8090/frames -f v4l2 -pix_fmt yuv420p /dev/video10 &>/tmp/dysco-cam.log &
# 3) tools
for bin in docker scrcpy adb ffmpeg; do command -v "$bin" >/dev/null || echo "missing $bin"; done

echo "camera devices:"; ls -la /dev/video* 2>/dev/null || true
echo "next: VIDEO_AGENT_TOKEN=... DYSCO_API_BASE=https://... node src/video-agent.mjs"
