import { measureVoiceFrame, pitchVariation } from '../acoustic-metrics.js';
/* IRIS: live local-microphone acoustic visualization. No psychological
   stress, deception or emotion inference. No simulated numerical readouts. */
(function (root) {
  const tau = Math.PI * 2;
  const { cos, sin, PI, exp, round, min, max, abs } = Math;
  const COLORS = { pink: '#ff459e', blue: '#94a2ff', grid: '#382044', muted: '#cc9ac8', white: '#e6ffff', dark: '#100811' };
  const PEAKS = [[.12,.36,.042],[.22,.85,.035],[.29,.5,.03],[.5,.97,.061],[.61,.37,.025],[.75,.72,.044],[.82,.36,.025]];

  function envelope(u) {
    let sum = .05;
    for (const [x, h, w] of PEAKS) sum += h * exp(-(((u - x) / w) ** 2));
    return sum;
  }

  class AudioScope {
    constructor(canvas) {
      this.canvas = canvas;
      this.output = canvas.getContext('2d');
      this.layer = document.createElement('canvas');
      this.ctx = this.layer.getContext('2d');
      this.mode = 'waiting';
      this.enabled = true;
      this.paused = false;
      this.glitches = true;
      this.phase = 0;
      this.active = false;
      this.muted = false;
      this.held = false;
      this.nodes = [];
      this.rms = [0, 0];
      this.gain = [1, 1];
      this.score = 0;
      this.reading = null;
      this.variation = null;
      this.analysisEnabled = true;
      this.destroyed = false;
      this.attachGeneration = 0;
      this.pitch = 0;
      this.prevPitch = 0;
      this.jitter = 0;
      this.lastPitchAt = 0;
      this.last = 0;
      this.W = 720; this.H = 320; this.dpr = 1;
      this.frame = requestAnimationFrame(this.tick.bind(this));
    }
    async attachStreams(local, remote, sharedCtx = null) {
      this.detach();
      const generation = this.attachGeneration;
      if (this.destroyed || !local?.getAudioTracks().length) return;
      this.mode = 'waiting';
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.ownsContext = !sharedCtx;
      const ctx=sharedCtx || new Ctx();
      this.audioContext = ctx;
      try { await ctx.resume(); } catch {}
      if (this.destroyed || generation !== this.attachGeneration) return;
      if (ctx.state === 'suspended') {
        try { await ctx.resume(); } catch {}
      }
      if (this.destroyed || generation !== this.attachGeneration || !this.audioContext) return;
      this.nodes = [local].map(stream => {
        if (!stream?.getAudioTracks().length) return null;
        const source = this.audioContext.createMediaStreamSource(stream);
        const analyser = this.audioContext.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.78;
        const silent = this.audioContext.createGain();
        silent.gain.value = 0;
        source.connect(analyser);
        analyser.connect(silent);
        silent.connect(this.audioContext.destination);
        return {
          source, analyser, silent, stream,
          time: new Float32Array(analyser.fftSize),
          freq: new Uint8Array(analyser.frequencyBinCount)
        };
      });
      this.mode = this.nodes[0] ? 'live' : 'waiting';
    }
    detach() {
      this.attachGeneration++;
      for (const n of this.nodes) { try { n?.source.disconnect(); n?.analyser.disconnect(); n?.silent.disconnect(); } catch {} }
      this.nodes = [];
      if (this.audioContext && this.ownsContext !== false) { try { this.audioContext.close()?.catch(()=>{}); } catch {} }
      this.audioContext = null;
      this.mode = 'waiting';
      this.clearReading();
    }
    clearReading() {
      this.reading=null; this.score=0; this.pitch=0; this.prevPitch=0;
      this.jitter=0; this.variation=null; this.lastPitchAt=0;
    }
    setAnalysisEnabled(value) { this.analysisEnabled=Boolean(value); if(!value)this.clearReading(); }
    canMeasure() {
      return this.analysisEnabled && this.mode==='live' && this.active && !this.held && !this.muted &&
        this.audioContext?.state==='running' && this.nodes[0]?.stream.getAudioTracks().some(t=>t.readyState==='live'&&t.enabled);
    }
    resume() {
      if (this.audioContext && ['suspended','interrupted'].includes(this.audioContext.state)) this.audioContext.resume().catch(() => {});
    }
    setPaused(value) { this.paused = Boolean(value); }
    setGlitch(value) { this.glitches = Boolean(value); }
    energy(channel = 0) {
      return channel===0 && this.canMeasure() ? this.reading?.rms ?? null : null;
    }
    measure() {
      if(!this.canMeasure()){this.clearReading();return;}
      const now=performance.now();
      // Pitch estimation is intentionally throttled independently of animation.
      if(now-this.lastPitchAt<220&&this.reading)return;
      const node=this.nodes[0];
      node.analyser.getFloatTimeDomainData(node.time);
      const reading=measureVoiceFrame(node.time,this.audioContext.sampleRate);
      this.lastPitchAt=now;
      if(!reading){this.clearReading();return;}
      this.variation=pitchVariation(this.prevPitch||null,reading.pitch);
      this.prevPitch=reading.pitch||0;
      this.pitch=reading.pitch||0;
      this.score=reading.level;
      this.reading=reading;
    }
    resize() {
      const rect = this.canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = Math.max(240, Math.round(rect.width || 720));
      const h = Math.max(96, Math.round(rect.height || 320));
      if (this.W !== w || this.H !== h || this.dpr !== dpr || this.layer.width !== Math.round(w*dpr) || this.layer.height !== Math.round(h*dpr)) {
        this.W = w; this.H = h; this.dpr = dpr;
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
        this.layer.width = this.canvas.width;
        this.layer.height = this.canvas.height;
      }
    }
    draw(t) {
      this.resize();
      const { W, H, dpr } = this;
      const ctx = this.ctx;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const cx = W / 2, cy = H * .48;
      const R = min(W * .19, H * .40);
      const k = R / 129;
      const a = t * tau;
      const live = this.canMeasure() && this.reading !== null;

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = COLORS.dark;
      ctx.fillRect(0, 0, W, H);

      /* waveform ribbons behind the dial */
      const waveColors = [COLORS.grid, '#67357b', COLORS.blue, '#514790', '#433064', COLORS.pink, COLORS.grid, COLORS.grid];
      waveColors.forEach((color, j) => {
        ctx.beginPath();
        for (let x = 0; x <= W; x += 2) {
          const u = (x / W) * 720;
          let h = sin(u * .044 + a * 3 + j * .18) * cos(u * .014 - a) * (.6 + .4 * sin(a * 2 + u * .065)) * 57 * k;
          if (live) h *= .35 + this.score / 60;
          ctx.lineTo(x, cy - 7 * k + h + j * 2 * k);
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(1, 1 * k);
        ctx.stroke();
      });

      /* opaque disk mask */
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, tau);
      ctx.fillStyle = COLORS.dark;
      ctx.fill();

      /* guide rings */
      for (const radius of [79, 92, 124, 143]) {
        ctx.beginPath(); ctx.arc(cx, cy, radius * k, 0, tau);
        ctx.strokeStyle = COLORS.grid; ctx.lineWidth = 1; ctx.stroke();
      }

      /* radial bars: live frequency data or Iris envelope */
      const node = live ? (this.nodes[0] || this.nodes[1]) : null;
      if (node) node.analyser.getByteFrequencyData(node.freq);
      const bars = 180;
      for (let j = 0; j < bars; j++) {
        const q = j * tau / bars;
        let level;
        if (node && live) {
          const idx = Math.min(node.freq.length - 1, Math.floor(Math.pow(j / bars, 1.4) * node.freq.length * .55));
          const f = node.freq[idx] / 255;
          level = f;
        } else {
          level = envelope((j / bars + t) % 1) * (.65 + .35 * sin(53 * q + a * 4));
        }
        const h = (4 + level * 43) * k;
        const inner = 96 * k, outer = inner + h;
        ctx.beginPath();
        ctx.moveTo(cx + inner * cos(q), cy + inner * sin(q));
        ctx.lineTo(cx + outer * cos(q), cy + outer * sin(q));
        ctx.strokeStyle = j % 90 < 50 ? COLORS.pink : COLORS.blue;
        ctx.lineWidth = Math.max(1.2, 2 * k);
        ctx.stroke();
        if (j % 3 === 0) {
          ctx.beginPath();
          ctx.moveTo(cx + 145 * k * cos(q), cy + 145 * k * sin(q));
          ctx.lineTo(cx + 149 * k * cos(q), cy + 149 * k * sin(q));
          ctx.strokeStyle = COLORS.muted; ctx.lineWidth = 1; ctx.stroke();
        }
      }

      /* rotating arcs */
      for (let j = 0; j < 4; j++) {
        ctx.beginPath();
        ctx.arc(cx, cy, 86 * k, a + j * PI / 2, a + j * PI / 2 + .3 * PI);
        ctx.strokeStyle = COLORS.blue; ctx.lineWidth = Math.max(2, 3 * k); ctx.stroke();
      }

      /* typography */
      const text = (x, y, str, size, color, align = 'left', bold = false) => {
        ctx.fillStyle = color;
        ctx.font = `${size}px ${bold ? 'IrisSpace' : 'IrisMono'}, monospace`;
        ctx.textAlign = align;
        ctx.textBaseline = 'middle';
        ctx.fillText(str, x, y);
      };
      const f = (n) => Math.max(9, n * k);
      text(cx, cy - 45 * k, 'LEVEL', f(14), COLORS.muted, 'center');
      text(cx, cy + 3 * k, live ? String(this.score) : '—', f(72), COLORS.white, 'center', true);
      text(cx, cy + 45 * k, '/ 100', f(14), COLORS.pink, 'center');
      text(16, 20, 'IRIS', f(30), COLORS.pink, 'left', true);
      text(16, 40, 'VOICE SCAN', f(12), COLORS.muted);
      text(W - 14, 20, live ? '◉  MIC LIVE' : '◉  WAITING', f(12), COLORS.blue, 'right');
      text(16, H - 26, 'PITCH', f(11), COLORS.muted);
      text(16, H - 10, live && this.pitch ? `${this.pitch} Hz` : '— Hz', f(15), COLORS.white);
      text(W - 14, H - 26, 'PITCH CHANGE', f(11), COLORS.muted, 'right');
      text(W - 14, H - 10, live && this.variation!=null ? `${this.variation.toFixed(1)} %` : '— %', f(15), COLORS.white, 'right');

      /* horizontal tears */
      const frame = Math.floor(t * 80);
      if (this.glitches && [6, 7, 28, 49, 50, 51, 72].includes(frame)) {
        for (let n = 1; n <= 6; n++) {
          const y = 8 + Math.floor((H - 16) * abs(sin(frame * 7 + n * 13)));
          const shift = round(12 * cos(frame + n * 26));
          ctx.drawImage(this.layer, 0, y * dpr, W * dpr, (3 + n * 2) * dpr, shift, y, W, 2 + n);
        }
      }

      /* composite to output with bloom + scanlines */
      const out = this.output;
      out.setTransform(1, 0, 0, 1, 0, 0);
      out.clearRect(0, 0, W * dpr, H * dpr);
      out.drawImage(this.layer, 0, 0);
      out.save();
      out.globalCompositeOperation = 'lighter';
      out.globalAlpha = .30;
      out.filter = `blur(${Math.max(4, 10 * k)}px)`;
      out.drawImage(this.layer, 0, 0);
      out.restore();
      out.fillStyle = 'rgba(0,0,0,.16)';
      for (let y = 2; y < H * dpr; y += 8) out.fillRect(0, y, W * dpr, 2);
    }
    tick(now) {
      if (!this.canvas.isConnected) { this.destroy(); return; }
      const running = this.enabled && !document.hidden && !this.paused;
      if (running) {
        if (this.last) this.phase = (this.phase + (now - this.last) / 4000) % 1;
        this.last = now;
      } else {
        this.last = now;
      }
      // Always update measurement on a separate cadence, even when the user
      // disables animation. Never leave stale readings on muted/ended calls.
      if(!document.hidden)this.measure();
      if (running || !this._drawn || (!running && now-(this._lastDraw||0)>500)) {
        this.draw(this.phase);
        this._lastDraw=now;
        this._drawn = true;
      }
      this.frame = requestAnimationFrame(this.tick.bind(this));
    }
    destroy() {
      this.destroyed=true;
      cancelAnimationFrame(this.frame);
      this.detach();
    }
  }
  root.AudioScope = AudioScope;
})(globalThis);
