/* AudioScope: live WebRTC signal visualization with adaptive gain, smoothed
   frequency bars and a reactive energy readout. Never requests microphone
   access or records. */
(function (root) {
  class AudioScope {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.mode = 'demo';
      this.enabled = true;
      this.phase = 0;
      this.muted = false;
      this.held = false;
      this.active = false;
      this.nodes = [];
      this.gain = [1, 1];
      this.level = [0, 0];
      this.bars = [new Float32Array(40), new Float32Array(40)];
      this.frame = requestAnimationFrame(this.tick.bind(this));
    }
    async attachStreams(local, remote) {
      this.detach();
      this.mode = 'live';
      this.gain = [1, 1];
      this.level = [0, 0];
      this.bars = [new Float32Array(40), new Float32Array(40)];
      this.audioContext = new (window.AudioContext || window.webkitAudioContext)();
      await this.audioContext.resume();
      this.nodes = [local, remote].map(stream => {
        if (!stream?.getAudioTracks().length) return null;
        const source = this.audioContext.createMediaStreamSource(stream);
        const analyser = this.audioContext.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);
        return {
          source, analyser,
          time: new Float32Array(analyser.fftSize),
          freq: new Uint8Array(analyser.frequencyBinCount)
        };
      });
    }
    detach() {
      for (const n of this.nodes) { n?.source.disconnect(); n?.analyser.disconnect(); }
      this.nodes = [];
      if (this.audioContext) { this.audioContext.close().catch(() => {}); this.audioContext = null; }
    }
    demoWave(channel, i) {
      if (!this.active || this.held || (channel === 0 && this.muted)) return 0;
      const t = this.phase * 9;
      const carrier = Math.sin(i * 0.24 - t + channel * 1.7);
      const speech = 0.25 + 0.75 * Math.pow(Math.abs(Math.sin(i * 0.045 + this.phase * 1.3 + channel)), 1.5);
      const flutter = Math.sin(i * 0.011 + this.phase * 0.7 + channel) * 0.35 + 0.65;
      return carrier * speech * flutter * 0.72;
    }
    sample(channel, i) {
      const n = this.nodes[channel];
      if (this.mode === 'live') {
        if (!n) return 0;
        const idx = Math.min(n.time.length - 1, Math.floor(i * n.time.length / 720));
        return n.time[idx] * this.gain[channel];
      }
      return this.demoWave(channel, i) * (1 + this.level[channel] * 0.5);
    }
    energy(channel = 0) {
      const n = this.nodes[channel];
      if (this.mode === 'live') {
        if (!n) return null;
        n.analyser.getFloatTimeDomainData(n.time);
        let sum = 0;
        for (let i = 0; i < n.time.length; i++) sum += n.time[i] * n.time[i];
        const rms = Math.sqrt(sum / n.time.length);
        const target = Math.min(1, Math.max(0, rms * this.gain[channel] * 0.85));
        this.level[channel] += (target - this.level[channel]) * (target > this.level[channel] ? 0.55 : 0.12);
        return this.level[channel];
      }
      if (!this.active || this.held || (this.muted && channel === 0)) return 0;
      return 0.35 + 0.4 * Math.abs(Math.sin(this.phase * 1.4 + channel));
    }
    tick() {
      if (!this.canvas.isConnected) { this.destroy(); return; }
      if (this.enabled && !document.hidden) {
        this.phase += 0.03;
        const c = this.ctx, w = this.canvas.width, h = this.canvas.height;
        c.clearRect(0, 0, w, h);

        /* backdrop grid */
        c.strokeStyle = 'rgba(112, 86, 150, 0.22)';
        c.lineWidth = 1;
        for (let i = 0; i < w; i += 24) { c.beginPath(); c.moveTo(i, 0); c.lineTo(i, h); c.stroke(); }
        for (let j = 0; j < h; j += 20) { c.beginPath(); c.moveTo(0, j); c.lineTo(w, j); c.stroke(); }
        c.strokeStyle = 'rgba(160, 130, 210, 0.16)';
        c.setLineDash([4, 6]);
        for (const y of [0.28 * h, 0.72 * h]) { c.beginPath(); c.moveTo(0, y); c.lineTo(w, y); c.stroke(); }
        c.setLineDash([]);

        for (let ch = 0; ch < 2; ch++) {
          const n = this.nodes[ch];
          const color = ch ? '#6be6e4' : '#c08cff';
          const mid = (ch ? 0.72 : 0.28) * h;
          const bandH = h * 0.40;

          /* adaptive gain keeps quiet speech visible and loud peaks controlled */
          if (this.mode === 'live' && n) {
            n.analyser.getFloatTimeDomainData(n.time);
            let sum = 0, peak = 0;
            for (let i = 0; i < n.time.length; i++) {
              const v = n.time[i];
              sum += v * v;
              const a = v < 0 ? -v : v;
              if (a > peak) peak = a;
            }
            const rms = Math.sqrt(sum / n.time.length);
            const drive = Math.max(rms, peak * 0.45);
            const targetGain = Math.max(1.2, Math.min(16, 0.62 / Math.max(drive, 0.004)));
            const g = this.gain[ch];
            this.gain[ch] = g + (targetGain - g) * (targetGain > g ? 0.14 : 0.025);
            const amp = Math.min(1, rms * this.gain[ch] * 0.9);
            this.level[ch] += (amp - this.level[ch]) * (amp > this.level[ch] ? 0.45 : 0.10);
          } else {
            const amp = this.energy(ch);
            this.level[ch] += (amp - this.level[ch]) * 0.2;
          }

          /* waveform with glow */
          c.strokeStyle = color;
          c.shadowColor = color;
          c.shadowBlur = 12 + this.level[ch] * 14;
          c.lineWidth = 1.8 + this.level[ch] * 1.4;
          c.beginPath();
          for (let i = 0; i < w; i += 2) {
            const s = Math.max(-1, Math.min(1, this.sample(ch, i * 720 / w)));
            const y = mid + s * bandH * (ch ? -1 : 1);
            i ? c.lineTo(i, y) : c.moveTo(i, y);
          }
          c.stroke();
          c.shadowBlur = 0;

          /* reactive frequency bars mirrored away from center line */
          const bars = this.bars[ch];
          const count = bars.length;
          if (n && this.mode === 'live') n.analyser.getByteFrequencyData(n.freq);
          for (let j = 0; j < count; j++) {
            let v;
            if (this.mode === 'live') {
              if (!n) v = 0;
              else {
                const lo = Math.floor(Math.pow(j / count, 1.55) * (n.freq.length * 0.55));
                const hi = Math.max(lo + 1, Math.floor(Math.pow((j + 1) / count, 1.55) * (n.freq.length * 0.55)));
                let m = 0;
                for (let k = lo; k < hi; k++) if (n.freq[k] > m) m = n.freq[k];
                const norm = m / 255;
                v = Math.pow(Math.min(1, norm * 1.35), 0.72);
              }
            } else {
              v = Math.abs(this.demoWave(ch, j * 19));
            }
            bars[j] = v > bars[j] ? bars[j] + (v - bars[j]) * 0.55 : bars[j] + (v - bars[j]) * 0.10;
            const bh = Math.max(1.5, bars[j] * bandH * 0.95);
            const bw = w / count - 2;
            const x = j * (w / count);
            const y = ch ? h * 0.97 - bh : h * 0.03;
            const alpha = 0.16 + bars[j] * 0.54;
            c.fillStyle = color + Math.round(alpha * 255).toString(16).padStart(2, '0');
            c.fillRect(x, y, bw, bh);
            if (bars[j] > 0.72) {
              c.fillStyle = 'rgba(255,255,255,0.55)';
              c.fillRect(x, ch ? y : y + bh - 2, bw, 2);
            }
          }
        }
      }
      this.frame = requestAnimationFrame(this.tick.bind(this));
    }
    destroy() { cancelAnimationFrame(this.frame); this.detach(); }
  }
  root.AudioScope = AudioScope;
})(globalThis);
