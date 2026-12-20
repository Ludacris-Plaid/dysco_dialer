#!/usr/bin/env bash
# Dysco cloud Android video-call host setup (Ubuntu 22.04/24.04, KVM + GPU)
# Run once as root on the host, then start the agent.
set -euo pipefail

# 1) Kernel modules: virtual camera (v4l2loopback) + ALSA loopback (audio bridge)
apt-get update
apt-get install -y ffmpeg adb android-tools-adb android-sdk-platform-tools-common \
  v4l2loopback-dkms alsa-utils docker.io curl jq || {
  echo "if android-tools-adb is unavailable, install Android SDK platform-tools manually into /opt/android-sdk/platform-tools and add adb to PATH"; }

modprobe v4l2loopback video_nr=10,11,12,13 card_label="DyscoCam-1,DyscoCam-2,DyscoCam-3,DyscoCam-4" exclusive_caps=1 || \
  echo "v4l2loopback missing: check Secure Boot / dkms"
modprobe snd-aloop || echo "snd-aloop missing; audio bridge needs snd-aloop or PipeWire"

# 2) Android SDK + emulator + AVD (KVM required)
if [ "${INSTALL_ANDROID:-1}" = "1" ]; then
  export ANDROID_SDK_ROOT=/opt/android-sdk
  mkdir -p "$ANDROID_SDK_ROOT/cmdline-tools"
  if [ ! -d "$ANDROID_SDK_ROOT/cmdline-tools/latest" ]; then
    curl -fsSL https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip -o /tmp/cmdline-tools.zip
    unzip -q /tmp/cmdline-tools.zip -d "$ANDROID_SDK_ROOT/cmdline-tools"
    mv "$ANDROID_SDK_ROOT/cmdline-tools/cmdline-tools" "$ANDROID_SDK_ROOT/cmdline-tools/latest"
  fi
  export PATH="$ANDROID_SDK_ROOT/cmdline-tools/latest/bin:$ANDROID_SDK_ROOT/platform-tools:$ANDROID_SDK_ROOT/emulator:$PATH"
  yes | sdkmanager --licenses >/dev/null 2>&1 || true
  sdkmanager "platform-tools" "emulator" "system-images;android-34;google_apis;x86_64" >/dev/null
  echo "no" | avdmanager create avd -n dysco -k "system-images;android-34;google_apis;x86_64" -d pixel_7 --force || true
  # install apps inside the AVD (or use adb install after first boot)
  echo "apps: adb install -r Telegram.apk (and WhatsApp.apk etc)"
fi

# 3) DeepFaceLive / lab frame feed -> /dev/video10 is handled by POST /camera/<sessionId>?token=...
#    or a local DeepFaceLive frame server piping into the agent. No manual ffmpeg needed.

echo "devices:"; ls -la /dev/video* /dev/snd 2>/dev/null | head -20
echo "next: VIDEO_AGENT_TOKEN=... DYSCO_API_BASE=... VIDEO_AGENT_BIND=0.0.0.0 node src/video-agent.mjs"
