#!/usr/bin/env python3
"""Estimate median F0 (Hz) from a mono 16-bit WAV file. Prints 0 when unvoiced."""
import sys, wave
try:
    import numpy as np
except Exception:
    print(0); sys.exit(0)
try:
    w = wave.open(sys.argv[1], "rb")
    sr = w.getframerate()
    n = w.getnframes()
    raw = w.readframes(n)
    ch = w.getnchannels()
    w.close()
    data = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        data = data.reshape(-1, ch).mean(axis=1)
    frame, hop = 2048, 1024
    f0s = []
    lo = max(2, int(sr / 450))
    hi = max(lo + 1, int(sr / 70))
    for i in range(0, max(0, len(data) - frame), hop):
        chunk = data[i:i + frame]
        rms = float(np.sqrt(np.mean(chunk * chunk)))
        if rms < 0.012:
            continue
        chunk = chunk - chunk.mean()
        corr = np.correlate(chunk, chunk, "full")[frame - 1:]
        if corr[0] <= 0:
            continue
        seg = corr[lo:min(hi, len(corr))]
        if seg.size == 0:
            continue
        lag = lo + int(np.argmax(seg))
        peak = float(corr[lag])
        if peak > 0.3 * float(corr[0]):
            f0s.append(sr / lag)
    print(int(round(float(np.median(f0s)))) if f0s else 0)
except Exception:
    print(0)
