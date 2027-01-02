#!/usr/bin/env bash
# Read-only diagnostics. No environment dump, log export, APK install, or account access.
set -u
echo '=== Dysco Android host diagnostic ==='
printf 'UTC time: '; date -u '+%Y-%m-%dT%H:%M:%SZ'
printf 'Architecture: '; uname -m
printf 'KVM device accessible: '; if [[ -r /dev/kvm && -w /dev/kvm ]]; then echo yes; else echo no; fi
for cmd in node adb ffmpeg; do
  if command -v "$cmd" >/dev/null 2>&1; then
    case "$cmd" in
      node) node --version;;
      adb) adb version | sed -n '1p';;
      ffmpeg) ffmpeg -version | sed -n '1p';;
    esac
  else printf '%s missing\n' "$cmd"; fi
done
EMU="${EMULATOR_BIN:-emulator}"
if command -v "$EMU" >/dev/null 2>&1; then
  "$EMU" -version 2>&1 | sed -n '1,3p'
  if "$EMU" -list-avds 2>/dev/null | grep -Fxq "${VIDEO_AVD_NAME:-dysco}"; then echo 'Requested AVD exists: yes'; else echo 'Requested AVD exists: no'; fi
else echo 'Emulator missing'; fi
printf 'Configured dedicated slot count: %s\n' "${VIDEO_SLOTS:-1}"
if [[ "${VIDEO_PHYSICAL_HOST_CAMERA:-none}" == none ]]; then echo 'Configured host camera: none'; else echo 'Configured host camera: selected (genuine device must be validated on host)'; fi
if [[ "${VIDEO_AUDIO_PULSE:-false}" == true ]]; then echo 'Audio configuration: PulseAudio'; elif [[ -n "${VIDEO_AUDIO_IN_DEV:-}" || -n "${VIDEO_AUDIO_OUT_DEV:-}" ]]; then echo 'Audio configuration: ALSA'; else echo 'Audio configuration: not configured'; fi
for cmd in paplay parec aplay arecord; do command -v "$cmd" >/dev/null 2>&1 && echo "$cmd present"; done
if command -v curl >/dev/null 2>&1; then
  printf 'Agent health: '; curl --silent --show-error --max-time 3 "http://127.0.0.1:${VIDEO_AGENT_PORT:-8800}/health" || true; echo
fi
APK_DIR="${VIDEO_APK_DIR:-/var/lib/dysco/official-apks}"
echo '=== Approved app package inventory (filename existence only) ==='
for entry in 'telegram:org.telegram.messenger org.telegram.messenger.web' 'whatsapp:com.whatsapp' 'signal:org.thoughtcrime.securesms' 'meet:com.google.android.apps.meetings com.google.android.apps.tachyon' 'zoom:us.zoom.videomeetings' 'discord:com.discord' 'teams:com.microsoft.teams com.microsoft.teams.phone' 'instagram:com.instagram.android' 'browser:com.android.chrome'; do
  app="${entry%%:*}"; pkgs="${entry#*:}"; found=no
  [[ -f "$APK_DIR/$app.apk" ]] && found=yes
  for pkg in $pkgs; do [[ -f "$APK_DIR/$pkg.apk" ]] && found=yes; done
  echo "$app vendor APK present: $found"
  if command -v adb >/dev/null 2>&1 && [[ "$(adb -s emulator-5554 get-state 2>/dev/null)" == device ]]; then
    for pkg in $pkgs; do
      version=$(adb -s emulator-5554 shell dumpsys package "$pkg" 2>/dev/null | awk '/^[[:space:]]*versionName=/{sub(/^[[:space:]]*versionName=/,"");print;exit}')
      [[ -z "$version" ]] || printf '  installed %s version %s\n' "$pkg" "$version"
    done
  fi
done
echo 'No account data, camera images, tokens or private configuration were collected.'
echo 'Browser-to-Android genuine camera passthrough, call connectivity and verified call events require supervised testing.'
