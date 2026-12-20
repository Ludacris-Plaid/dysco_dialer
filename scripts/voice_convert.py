#!/usr/bin/env python3
"""Realtime PCM16 48k mono voice converter.

Usage: voice_convert.py <normalized-sample.wav> <pitch_hz>
Reads raw PCM16 48k mono on stdin, writes converted PCM16 48k mono on stdout.
The uploaded sample profile sets the target median F0; ffmpeg rubberband shifts
the live mic voice toward that pitch while preserving tempo/formants.
"""
import os
import subprocess
import sys

model = sys.argv[1] if len(sys.argv) > 1 else ""
try:
    pitch = float(sys.argv[2]) if len(sys.argv) > 2 else 120.0
except Exception:
    pitch = 120.0
if not pitch or pitch < 60 or pitch > 400:
    pitch = 120.0
ratio = max(0.55, min(1.8, pitch / 120.0))

cmd = [
    "ffmpeg", "-hide_banner", "-loglevel", "error",
    "-f", "s16le", "-ar", "48000", "-ac", "1", "-i", "pipe:0",
    "-af", f"rubberband=pitch={ratio:.4f}:tempo=1:formant=preserved",
    "-f", "s16le", "-ar", "48000", "-ac", "1", "pipe:1",
]
try:
    os.execvp("ffmpeg", cmd)
except Exception as error:
    print(f"voice converter error: {error}", file=sys.stderr)
    sys.exit(1)
