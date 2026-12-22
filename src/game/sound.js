// Procedural Web Audio foley synthesizer (0 external audio files).
// Driven by physical foot touchdowns and movement events from Character.sfxEvents.

export class SoundEngine {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.noise = null;
    this.muted = false;
    this.lastStep = { left: 0, right: 0 };
    this.lastWade = 0;

    if (typeof window !== 'undefined') {
      const unlock = () => this.ensure();
      window.addEventListener('pointerdown', unlock, { passive: true });
      window.addEventListener('keydown', unlock, { passive: true });
      window.addEventListener('touchstart', unlock, { passive: true });
    }
  }

  setMuted(muted) {
    this.muted = !!muted;
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.muted ? 0 : 0.42, this.ctx.currentTime, 0.02);
    }
  }

  ensure() {
    if (this.muted || typeof window === 'undefined') return false;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    if (!this.ctx) {
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.42;
      this.master.connect(this.ctx.destination);

      // 1.5 s warm pink-tilted noise buffer reused across all foley voices
      const len = Math.floor(this.ctx.sampleRate * 1.5);
      this.noise = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = this.noise.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.997 * b0 + w * 0.029;
        b1 = 0.985 * b1 + w * 0.032;
        b2 = 0.950 * b2 + w * 0.048;
        data[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + w * 0.18) * 1.45));
      }
    }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx.state === 'running';
  }

  _noiseSrc(t, dur, pan = 0) {
    const src = this.ctx.createBufferSource();
    src.buffer = this.noise;
    const maxOffset = Math.max(0.01, this.noise.duration - dur - 0.02);
    src.start(t, Math.random() * maxOffset, dur + 0.02);
    let out = this.master;
    if (this.ctx.createStereoPanner && Math.abs(pan) > 0.01) {
      const p = this.ctx.createStereoPanner();
      p.pan.setValueAtTime(Math.max(-0.6, Math.min(0.6, pan)), t);
      p.connect(this.master);
      out = p;
    }
    return { src, out };
  }

  play(ev, hero = null) {
    if (this.muted || !this.ensure()) return;
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const jit = 0.93 + Math.random() * 0.14;

    if (ev.type === 'step') {
      const side = ev.side === 'left' ? 'left' : 'right';
      if (t - this.lastStep[side] < 0.065) return;
      this.lastStep[side] = t;
      const pan = side === 'left' ? -0.14 : 0.14;
      const spd = Math.min(1, Math.max(0.18, (ev.speed ?? 1.2) / 4.4));
      const stealth = 1 - 0.58 * (ev.crouch ?? 0);
      const wet = (hero?.waterDepth ?? 0) > 0.04;

      if (wet) {
        const dur = 0.11;
        const { src, out } = this._noiseSrc(t, dur, pan);
        const bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(620 * jit, t);
        bp.frequency.exponentialRampToValueAtTime(1180 * jit, t + dur);
        bp.Q.value = 1.9;
        const g = ctx.createGain();
        const peak = 0.16 * spd * stealth;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.linearRampToValueAtTime(peak, t + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        src.connect(bp); bp.connect(g); g.connect(out);
        return;
      }

      // Soft sole thump + subtle stone scuff
      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime((125 + 30 * spd) * jit, t);
      osc.frequency.exponentialRampToValueAtTime(48 * jit, t + 0.048);
      const thump = (0.07 + 0.12 * spd) * stealth;
      og.gain.setValueAtTime(thump, t);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.052);
      osc.connect(og); og.connect(this.master);
      osc.start(t); osc.stop(t + 0.055);

      const dur = 0.055;
      const { src, out } = this._noiseSrc(t, dur, pan);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime((950 + 550 * spd) * jit, t);
      bp.Q.value = 1.4;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.linearRampToValueAtTime((0.045 + 0.085 * spd) * stealth, t + 0.006);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(bp); bp.connect(ng); ng.connect(out);
      return;
    }

    if (ev.type === 'jump' || ev.type === 'vault') {
      const isVault = ev.type === 'vault';
      if (isVault) {
        // Palm tap on the barrier top
        const osc = ctx.createOscillator();
        const og = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(185 * jit, t);
        osc.frequency.exponentialRampToValueAtTime(72, t + 0.06);
        og.gain.setValueAtTime(0.16, t);
        og.gain.exponentialRampToValueAtTime(0.0001, t + 0.065);
        osc.connect(og); og.connect(this.master);
        osc.start(t); osc.stop(t + 0.07);
      }
      const dur = isVault ? 0.16 : 0.12;
      const { src, out } = this._noiseSrc(t, dur);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(340 * jit, t);
      bp.frequency.exponentialRampToValueAtTime((isVault ? 880 : 680) * jit, t + dur);
      bp.Q.value = 1.3;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(isVault ? 0.14 : 0.10, t + 0.022);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(bp); bp.connect(g); g.connect(out);
      return;
    }

    if (ev.type === 'land') {
      const k = Math.min(1, Math.max(0.15, ((ev.v ?? 2.5) - 0.8) / 6.2));
      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime((105 + 25 * k) * jit, t);
      osc.frequency.exponentialRampToValueAtTime(36, t + 0.09 + 0.06 * k);
      og.gain.setValueAtTime(0.14 + 0.24 * k, t);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.10 + 0.07 * k);
      osc.connect(og); og.connect(this.master);
      osc.start(t); osc.stop(t + 0.18);

      const dur = 0.08 + 0.06 * k;
      const { src, out } = this._noiseSrc(t, dur);
      const lp = ctx.createBiquadFilter();
      lp.type = 'bandpass';
      lp.frequency.setValueAtTime((720 + 380 * k) * jit, t);
      lp.Q.value = 1.1;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.08 + 0.16 * k, t);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(lp); lp.connect(ng); ng.connect(out);
      return;
    }

    if (ev.type === 'slide' || ev.type === 'roll') {
      const isSlide = ev.type === 'slide';
      const dur = isSlide ? 0.42 : 0.30;
      const { src, out } = this._noiseSrc(t, dur);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime((isSlide ? 1150 : 620) * jit, t);
      bp.frequency.exponentialRampToValueAtTime(310 * jit, t + dur);
      bp.Q.value = isSlide ? 1.5 : 1.1;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(isSlide ? 0.16 : 0.13, t + 0.035);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(bp); bp.connect(g); g.connect(out);
      return;
    }

    if (ev.type === 'wade') {
      if (t - this.lastWade < 0.16) return;
      this.lastWade = t;
      const dur = 0.20;
      const { src, out } = this._noiseSrc(t, dur);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(430 * jit, t);
      bp.frequency.exponentialRampToValueAtTime(790 * jit, t + dur * 0.7);
      bp.Q.value = 2.1;
      const g = ctx.createGain();
      const amp = Math.min(0.16, 0.07 + 0.04 * (ev.speed ?? 1));
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(amp, t + 0.04);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(bp); bp.connect(g); g.connect(out);
      return;
    }

    if (ev.type === 'splash') {
      const big = !!ev.big;
      const dur = big ? 0.42 : 0.28;
      const { src, out } = this._noiseSrc(t, dur);
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(big ? 1650 : 1200, t);
      lp.frequency.exponentialRampToValueAtTime(340, t + dur);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(big ? 0.28 : 0.18, t + 0.025);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(lp); lp.connect(g); g.connect(out);
      return;
    }

    if (ev.type === 'pickup') {
      const osc = ctx.createOscillator();
      const og = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(145, t);
      osc.frequency.exponentialRampToValueAtTime(235, t + 0.075);
      og.gain.setValueAtTime(0.13, t);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.085);
      osc.connect(og); og.connect(this.master);
      osc.start(t); osc.stop(t + 0.09);
      return;
    }

    if (ev.type === 'throw') {
      const dur = 0.17;
      const { src, out } = this._noiseSrc(t, dur);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.setValueAtTime(290, t);
      bp.frequency.exponentialRampToValueAtTime(920, t + 0.07);
      bp.frequency.exponentialRampToValueAtTime(380, t + dur);
      bp.Q.value = 1.4;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.19, t + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      src.connect(bp); bp.connect(g); g.connect(out);
    }
  }
}
