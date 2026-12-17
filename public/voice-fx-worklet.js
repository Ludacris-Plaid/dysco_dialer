class DyscoFxProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'semitones', defaultValue: 0, minValue: -9, maxValue: 9, automationRate: 'k-rate' },
      { name: 'gain', defaultValue: 1, minValue: 0.2, maxValue: 2.5, automationRate: 'k-rate' }
    ];
  }

  constructor() {
    super();
    this.size = 32768;
    this.buffer = new Float32Array(this.size);
    this.write = 0;
    this.sample = 0;
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (!output) return true;
    if (!input) { output.fill(0); return true; }
    const semitones = parameters.semitones[0];
    const gain = parameters.gain[0];
    const ratio = Math.pow(2, semitones / 12);
    const grain = Math.max(128, Math.floor(sampleRate * 0.045));
    const period = grain / ratio;
    for (let i = 0; i < output.length; i++) {
      const sample = input[i] || 0;
      this.buffer[this.write] = sample;
      this.write = (this.write + 1) & (this.size - 1);
      this.sample++;
      if (Math.abs(semitones) < 0.01) {
        output[i] = sample * gain;
        continue;
      }
      let mixed = 0;
      for (let tap = 0; tap < 2; tap++) {
        const phase = (this.sample + tap * period * 0.5) % period;
        const position = Math.max(0, Math.floor(phase * ratio));
        const distance = grain - position;
        const index = (this.write - distance - 1 + this.size) & (this.size - 1);
        const window = Math.sin(Math.PI * phase / period);
        mixed += this.buffer[index] * window * window;
      }
      output[i] = Math.max(-1, Math.min(1, mixed * gain));
    }
    return true;
  }
}

registerProcessor('dysco-fx', DyscoFxProcessor);
