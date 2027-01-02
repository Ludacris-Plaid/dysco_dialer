// Keep the capture stream alive when SIP.js replaces its sending track.
export function cloneInput(base, enabled, Stream = MediaStream) {
  const source = base.getAudioTracks().find(t => t.readyState === 'live');
  if (!source) throw Error('No live microphone track');
  const track = source.clone();
  track.enabled = enabled;
  return new Stream([track]);
}

// Exclusive fallback. Never open a second audible route or silently switch a
// selected headset to the default speaker.
export function fallbackAudio(audio, stream, sink, blocked,
  Context = globalThis.AudioContext || globalThis.webkitAudioContext) {
  if (!Context || (sink && !Context.prototype.setSinkId)) return null;
  let ctx, source, gain, closed = false, routed = !sink;
  function close() {
    if (closed) return;
    closed = true;
    if (ctx) ctx.onstatechange = null;
    source?.disconnect();
    gain?.disconnect();
    ctx?.close().catch(() => {});
  }
  try {
    audio.muted = true;
    audio.pause();
    ctx = new Context();
    source = ctx.createMediaStreamSource(stream);
    gain = ctx.createGain();
    source.connect(gain);
    if (routed) gain.connect(ctx.destination);
    const report = () => { if (!closed) blocked(!routed || ctx.state !== 'running'); };
    ctx.onstatechange = report;
    let routing;
    return {ctx, gain, close, async resume() {
      if (closed) return;
      try {
        const ready = ctx.resume();
        if (!routed) {
          routing ??= ctx.setSinkId(sink).then(() => {
            if (!closed) { gain.connect(ctx.destination); routed = true; }
          }).finally(() => { routing = null; });
        }
        await Promise.all([ready, routing]);
        report();
      } catch { if (!closed) blocked(true); }
    }};
  } catch { close(); return null; }
}
