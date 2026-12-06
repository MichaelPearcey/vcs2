// One worklet per speaker. Resample mono audio to 16 kHz and group speech by pauses.
class Utterances extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(320);
    this.index = 0;
    this.phase = 0;
    this.sum = 0;
    this.samples = 0;
    this.noise = 0.0015;
    this.prefix = [];
    this.frames = [];
    this.voiced = 0;
    this.quiet = 0;
  }

  frameReady(frame) {
    let energy = 0;
    for (const x of frame) energy += (x / 32768) ** 2;
    const rms = Math.sqrt(energy / frame.length);
    const speech = rms > Math.max(0.003, Math.min(0.025, this.noise * 2.7));
    if (!this.frames.length && !speech) {
      this.noise = this.noise * 0.98 + rms * 0.02;
      this.prefix.push(frame);
      if (this.prefix.length > 12) this.prefix.shift();
      return;
    }
    if (!this.frames.length) this.frames = this.prefix.splice(0);
    this.frames.push(frame);
    this.voiced += Number(speech);
    this.quiet = speech ? 0 : this.quiet + 1;
    // A short clause often continues after a hesitation. Keep it with the rest of the thought.
    const pause = this.frames.length > 475 ? 18 : (this.voiced < 120 ? 62 : 48);
    if (this.quiet < pause && this.frames.length < 600) return;
    if (this.voiced >= 7) {
      const pcm = new Int16Array(this.frames.length * 320);
      this.frames.forEach((part, i) => pcm.set(part, i * 320));
      this.port.postMessage(pcm.buffer, [pcm.buffer]);
    }
    this.frames = [];
    this.quiet = this.voiced = 0;
  }

  process(inputs) {
    const audio = inputs[0][0];
    if (!audio) return true;
    for (const value of audio) {
      this.sum += value;
      this.samples++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      const sample = Math.max(-1, Math.min(1, this.sum / this.samples));
      this.frame[this.index++] = Math.round(sample * 32767);
      this.sum = this.samples = 0;
      if (this.index === this.frame.length) {
        this.frameReady(this.frame);
        this.frame = new Int16Array(320);
        this.index = 0;
      }
    }
    return true;
  }
}
registerProcessor("utterances", Utterances);

