#!/usr/bin/env bash
# Preflight for dedicated cloud Android hosts. Does not install software or alter system devices.
set -euo pipefail
: "${DYSCO_API_BASE:?Set DYSCO_API_BASE}"
: "${DYSCO_PUBLIC_ORIGIN:?Set DYSCO_PUBLIC_ORIGIN}"
: "${VIDEO_AGENT_TOKEN:?Set VIDEO_AGENT_TOKEN}"
[[ "${VIDEO_SLOTS:-1}" == 1 ]] || { echo "Use a dedicated one-slot AVD host"; exit 1; }
for tool in node adb ffmpeg "${EMULATOR_BIN:-emulator}"; do command -v "$tool" >/dev/null || { echo "Missing dependency: $tool"; exit 1; }; done
[[ -r /dev/kvm && -w /dev/kvm ]] || { echo "Dedicated host must have accessible /dev/kvm"; exit 1; }
"${EMULATOR_BIN:-emulator}" -list-avds | grep -Fx "${VIDEO_AVD_NAME:-dysco}" >/dev/null || { echo "Create a clean AVD first"; exit 1; }
echo "Preflight passed. Start node src/video-agent.mjs as a dedicated service user."
echo "Install official vendor APKs into the configured VIDEO_APK_DIR and validate app compatibility."
