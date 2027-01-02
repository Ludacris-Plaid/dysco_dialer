// Start both tasks inside the user's gesture. Neither can authorize a call alone.
export async function prepareVoice(mic, register, mark) {
  await Promise.all([
    mic().then(() => mark('Mic')),
    register().then(() => mark('SIP'))
  ]);
}

export function setupClock(now = () => performance.now()) {
  const start = now(), stages = new Map();
  return {
    mark(name) {
      if (!stages.has(name)) stages.set(name, Math.round(now() - start));
    },
    summary() {
      return Array.from(stages, ([name, ms]) => name + ' ' + (ms / 1000).toFixed(2) + 's').join(' · ');
    }
  };
}

export function releaseMic(media) {
  media.micGeneration = (media.micGeneration || 0) + 1;
  const stream = media.micStream;
  media.micStream = null;
  media.micPromise = null;
  stream?.getTracks().forEach(t => t.stop());
}
export function acquireMic(media, devices = globalThis.navigator?.mediaDevices, profile = null) {
  if (media.micStream?.getAudioTracks().some(t => t.readyState === 'live')) return Promise.resolve(media.micStream);
  if (media.micPromise) return media.micPromise;
  if (!devices?.getUserMedia) return Promise.reject(Error('Microphone requires a secure browser and permission'));
  const generation = media.micGeneration || 0;
  const simple = {audio:true};
  const constraints = {audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true,channelCount:1}};
  const first = profile || simple;
  const promise = devices.getUserMedia(first).catch(error => {
    if ((media.micGeneration || 0) !== generation) throw Error('Microphone request cancelled');
    if (!['OverconstrainedError','ConstraintNotSatisfiedError','TypeError','NotReadableError'].includes(error.name)) throw error;
    return devices.getUserMedia(constraints);
  }).then(stream => {
    if ((media.micGeneration || 0) !== generation) {
      stream.getTracks().forEach(t => t.stop());
      throw Error('Microphone request cancelled');
    }
    if (!stream.getAudioTracks().some(t => t.readyState === 'live')) {
      stream.getTracks().forEach(t => t.stop());
      throw Error('No live microphone track available');
    }
    media.micStream = stream;
    return stream;
  }).finally(() => { if (media.micPromise === promise) media.micPromise = null; });
  media.micPromise = promise;
  return promise;
}
export function updateRemoteStream(audio, tracks, Stream = globalThis.MediaStream) {
  const existing = audio.srcObject?.getAudioTracks?.() || [];
  if (existing.length === tracks.length && tracks.every(t => existing.includes(t))) return false;
  audio.removeAttribute?.('src');
  audio.srcObject = tracks.length ? new Stream(tracks) : null;
  return true;
}
export function waitForRegistration(registerer, states, timeoutMs = 12000) {
  return new Promise((resolve,reject) => {
    let done = false;
    const settle = error => {
      if (done) return;
      done=true; clearTimeout(timer);
      registerer.stateChange.removeListener(listener);
      error ? reject(error) : resolve();
    };
    const listener = state => {
      if (state === states.Registered) settle();
      else if (state === states.Terminated) settle(Error('SIP registration terminated'));
    };
    const timer = setTimeout(() => settle(Error('SIP registration timed out')),timeoutMs);
    registerer.stateChange.addListener(listener);
    Promise.resolve().then(() => registerer.register({
      requestDelegate: {onReject: response => settle(Error('SIP registration rejected: '+(response?.message?.statusCode || 'unknown')))}
    })).catch(settle);
  });
}

// A receiver may exist before its first RTP packet. Only attach live tracks,
// and retry playback when the receiver becomes audible after an interruption.
export function monitorCallAudio(pc, { play, fail, mic, recoverInput = false, graceMs = 12000, setupMs = 20000 }) {
  const listeners = [], watched = new Set();
  let timer, stopped = false;
  function listen(target, name, fn) {
    if (!target?.addEventListener) return;
    target.addEventListener(name, fn);
    listeners.push(() => target.removeEventListener(name, fn));
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
    for (const remove of listeners.splice(0)) remove();
  }
  function lost(reason) {
    if (stopped) return;
    stop();
    fail(reason);
  }
  function refresh() {
    if (stopped) return;
    for (const receiver of pc.getReceivers()) {
      const {track} = receiver;
      if (track?.kind === 'audio' && !watched.has(track)) {
        try { if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 200; } catch {}
      }
      if (!track || track.kind !== 'audio' || watched.has(track)) continue;
      watched.add(track);
      listen(track, 'unmute', play);
      listen(track, 'ended', play);
    }
    play();
  }
  function check() {
    const states = [pc.iceConnectionState, pc.connectionState];
    if (states.includes('failed')) return lost('WebRTC connection failed');
    if (states.includes('disconnected')) {
      timer ??= setTimeout(() => lost('WebRTC connection lost'), graceMs);
      return;
    }
    if (states.includes('closed')) return stop();
    if (states.includes('connected') || states.includes('completed')) {
      clearTimeout(timer);
      timer = undefined;
      refresh();
    } else {
      timer ??= setTimeout(() => lost('Audio connection timed out'), setupMs);
    }
  }
  listen(pc, 'track', refresh);
  listen(pc, 'iceconnectionstatechange', check);
  listen(pc, 'connectionstatechange', check);
  for (const track of new Set([...(mic?.getAudioTracks() || []), ...pc.getSenders().map(s => s.track)])) {
    if (!recoverInput && track?.kind === "audio") listen(track, 'ended', () => lost('Microphone disconnected'));
  }
  check();
  if (!stopped && !watched.size) refresh();
  return stop;
}

// Detach playback before waiting for any signaling. A late BYE must never
// clear the next call's audio element or delay the backend hangup request.
export function detachPlayback(audio) {
  if (!audio) return;
  try { audio.pause(); } catch {}
  audio.srcObject = null;
  audio.muted = false;
}
export function allowCallInvite(media, current) {
  if (media.session || media.ending || media.answerError) return false;
  if (!current) return Boolean(media.dialPending);
  return !current.ended_at && ['reserved','queued','connecting','ringing'].includes(current.state);
}

// A healthy track can carry silence. Never restart capture just because the
// user is quiet, DTX is active, or packet counters are unavailable.
export function monitorUplink({ inspect, repair, report, now = Date.now }) {
  let since = null, attempted = false, healthySince = null, stopped = false, pending = false;
  return {
    stop() { stopped = true; },
    async tick(manual = false) {
      if (stopped || pending) return;
      const { allowed, problem } = inspect();
      if (!allowed) { since = healthySince = null; return; }
      if (!problem && !manual) {
        since = null;
        healthySince ??= now();
        if (now() - healthySince >= 5000) attempted = false;
        return;
      }
      healthySince = null;
      since ??= now();
      if (!manual && (attempted || now() - since < 1800)) return;
      pending = attempted = true;
      try {
        await repair();
        if (!stopped && inspect().allowed) report('Microphone reconnected. Check your mic level.');
      } catch (error) {
        if (!stopped && inspect().allowed) report(error.name === 'NotAllowedError'
          ? 'Allow microphone access, then tap Restore mic.'
          : 'Microphone unavailable. Tap Restore mic or end the call.');
      } finally { pending = false; }
    }
  };
}

export async function reconnectMic({ sender, valid, enabled = () => true, commit, fx, devices = navigator.mediaDevices, profile = null }) {
  const capture = {};
  let source;
  try {
    const stream = await acquireMic(capture, devices, profile);
    const track = stream.getAudioTracks().find(t => t.readyState === 'live');
    if (!valid() || !enabled() || !track) throw Error('Capture interrupted');
    if (track.muted) await new Promise(resolve => {
      const done = () => { clearTimeout(timer); track.removeEventListener?.('unmute', done); resolve(); };
      const timer = setTimeout(done, 1500);
      track.addEventListener?.('unmute', done, { once: true });
    });
    // Keep the replacement silent until the session and mute state are rechecked.
    track.enabled = false;
    if (fx) {
      // Never silently bypass effects and transmit unprocessed speech.
      if (fx.ctx.state !== 'running') await fx.ctx.resume();
      if (!valid() || fx.ctx.state !== 'running' || fx.processedTrack.readyState !== 'live')
        throw Error('Voice FX unavailable');
      source = fx.ctx.createMediaStreamSource(stream);
      source.connect(fx.node);
      if (sender.track !== fx.processedTrack) await sender.replaceTrack(fx.processedTrack);
    } else {
      await sender.replaceTrack(track);
    }
    if (!valid()) throw Error('Call changed');
    commit(stream, track, source);
    track.enabled = enabled();
  } catch (error) {
    source?.disconnect();
    releaseMic(capture);
    throw error;
  }
}

export function watchPackets(now = Date.now) {
  const states = [{}, {}];
  return ({packetsIn, packetsOut}, paused) => {
    const time = now();
    const [rx, tx] = [packetsIn, packetsOut].map((count, i) => {
      const s = states[i];
      if (paused || s.since == null || (Number.isFinite(count) && count !== s.last)) {
        s.since = time;
        s.seen = !paused && count > 0;
        s.last = count;
      }
      if (time - s.since >= 6000) return 'stalled';
      return s.seen && Number.isFinite(count) ? 'flow' : 'waiting';
    });
    if (rx === 'stalled' && tx === 'stalled') return 'No packet activity detected';
    if (rx === 'stalled') return 'No incoming packets detected';
    if (tx === 'stalled') return 'No outgoing packets detected · try Restore mic';
    return rx === 'flow' && tx === 'flow' ? 'Packets moving both ways' : 'Checking audio…';
  };
}
