class DyscoFxProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'semitones', defaultValue: 0, minValue: -12, maxValue: 12, automationRate: 'k-rate' },
      { name: 'gain', defaultValue: 1, minValue: 0.2, maxValue: 3, automationRate: 'k-rate' },
      { name: 'clarity', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'drive', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'ring', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'mix', defaultValue: 0.72, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'input', defaultValue: 1, minValue: 0, maxValue: 2, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.size = 32768;
    this.buffer = new Float32Array(this.size);
    this.write = 0;
    this.sample = 0;
    this.hpX = 0; this.hpY = 0;
    this.presX = 0; this.presY = 0;
    this.env = 0;
    this.ringPhase = 0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    if (!input) { output.fill(0); return true; }
    const semitones = parameters.semitones[0];
    const gain = parameters.gain[0];
    const clarity = parameters.clarity[0];
    const drive = parameters.drive?.[0] ?? 0;
    const ring = parameters.ring?.[0] ?? 0;
    const mix = parameters.mix?.[0] ?? 1;
    const inputGain = parameters.input?.[0] ?? 1;
    const ratio = Math.pow(2, semitones / 12);
    const grain = Math.max(128, Math.floor(sampleRate * 0.045));
    const period = grain / Math.max(0.00001, Math.abs(1 - ratio));

    for (let i = 0; i < output.length; i++) {
      const raw = (input[i] || 0) * inputGain;
      const dry = raw;
      let clean = raw;

      /* Clarity chain: 90 Hz high-pass, gentle presence lift, 3:1 soft compressor. */
      if (clarity > 0.001) {
        const hpAlpha = 0.965;
        this.hpY = hpAlpha * (this.hpY + clean - this.hpX);
        this.hpX = clean;
        clean = this.hpY;
        const pres = clean - 0.72 * this.presX;
        this.presX = clean;
        this.presY += 0.18 * (pres - this.presY);
        const boosted = clean + 0.55 * (pres - this.presY);
        const level = Math.abs(boosted);
        this.env = level > this.env ? this.env + 0.35 * (level - this.env) : this.env + 0.02 * (level - this.env);
        const thresh = 0.125;
        let compressed = boosted;
        if (this.env > thresh) {
          const target = thresh * Math.pow(this.env / thresh, 1 / 3);
          compressed = boosted * (target / this.env);
        }
        clean = raw * (1 - clarity) + compressed * 1.35 * clarity;
      }

      this.buffer[this.write] = clean;
      this.write = (this.write + 1) & (this.size - 1);
      this.sample++;

      let mixed = clean;
      if (Math.abs(semitones) >= 0.01) {
        mixed = 0;
        for (let tap = 0; tap < 2; tap++) {
          const phase = (this.sample + tap * period * 0.5) % period;
          // The delay slope must be 1 - ratio, not -ratio. The latter
          // shifts even negative semitone settings upward.
          const fraction = phase / period;
          const distance = 2 + grain * (ratio > 1 ? 1 - fraction : fraction);
          const whole = Math.floor(distance);
          const mix = distance - whole;
          const index = (this.write - whole - 1 + this.size) & (this.size - 1);
          const previous = (index - 1 + this.size) & (this.size - 1);
          const window = Math.sin(Math.PI * fraction);
          mixed += (this.buffer[index] * (1 - mix) + this.buffer[previous] * mix) * window * window;
        }
      }
      if (ring > 0.001) {
        this.ringPhase += 2 * Math.PI * 58 / sampleRate;
        if (this.ringPhase > Math.PI * 2) this.ringPhase -= Math.PI * 2;
        mixed = mixed * (1 - ring) + mixed * Math.sin(this.ringPhase) * ring * 1.8;
      }
      if (drive > 0.001) {
        const driveAmount = 1 + drive * 12;
        mixed = Math.tanh(mixed * driveAmount) / Math.tanh(driveAmount);
      }
      const blended = dry * (1 - mix) + mixed * mix;
      output[i] = Math.max(-1, Math.min(1, blended * gain));
    }
    return true;
  }
}

registerProcessor('dysco-fx', DyscoFxProcessor);
