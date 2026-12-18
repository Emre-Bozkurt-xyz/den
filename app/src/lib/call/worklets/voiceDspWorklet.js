/* global AudioWorkletProcessor, registerProcessor, sampleRate */
/**
 * Den Voice DSP AudioWorkletProcessor (48 kHz mono, zero-allocation hot loop).
 *
 * Runs AFTER the neural noise suppressor (DeepFilterNet3 or RNNoise) to deliver
 * Zoom-grade voice clarity and cut out distant background voices (e.g. a
 * roommate talking across the room):
 *
 *   input ─┬─▶ [200–4000 Hz speech-band sidechain] ─▶ [Adaptive near-field / manual gate]
 *          │                                                         │
 *          └─▶ [15 ms lookahead delay line] ─────────────────▶ [smooth gate gain]
 *                                                                    │
 *                                                                    ▼
 *                                                       [speech-only post-gate AGC]
 *                                                                    │
 *                                                                    ▼
 *                                                       [subtle 3.2 kHz clarity EQ]
 *                                                                    │
 *                                                                    ▼
 *                                                       [soft-knee peak limiter] ─▶ output
 *
 * Why this cuts out a roommate talking:
 *   Browser pre-AGC is turned OFF in ML modes, so a close mic speaker (-18 dBFS)
 *   stays 15–25 dB louder than someone talking across the room (-38 to -50 dBFS).
 *   The adaptive near-field tracker locks onto the close speaker's loudness and
 *   smoothly suppresses quieter distant voices, while the 15 ms lookahead opens
 *   the gate BEFORE soft starting consonants arrive (zero clipped word starts)
 *   and the speech-only leveler lifts your voice ONLY while the gate is open.
 */

const MIN_DB = -100;
const EPS = 1e-10;

function toDb(linear) {
  return linear > EPS ? 20 * Math.log10(linear) : MIN_DB;
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 2nd-order biquad filter coefficients (Audio EQ Cookbook, Robert Bristow-Johnson). */
function makeHighpass(fs, freq, q) {
  const w0 = (2 * Math.PI * freq) / fs;
  const c = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + c) / 2) / a0,
    b1: -(1 + c) / a0,
    b2: ((1 + c) / 2) / a0,
    a1: (-2 * c) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makeLowpass(fs, freq, q) {
  const w0 = (2 * Math.PI * freq) / fs;
  const c = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 - c) / 2) / a0,
    b1: (1 - c) / a0,
    b2: ((1 - c) / 2) / a0,
    a1: (-2 * c) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makePeaking(fs, freq, q, gainDb) {
  if (Math.abs(gainDb) < 0.05) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const a = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / fs;
  const c = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha / a;
  return {
    b0: (1 + alpha * a) / a0,
    b1: (-2 * c) / a0,
    b2: (1 - alpha * a) / a0,
    a1: (-2 * c) / a0,
    a2: (1 - alpha / a) / a0,
  };
}

function createBiquadState() {
  return { x1: 0, x2: 0, y1: 0, y2: 0 };
}

function stepBiquad(c, s, x) {
  const y = c.b0 * x + c.b1 * s.x1 + c.b2 * s.x2 - c.a1 * s.y1 - c.a2 * s.y2;
  s.x2 = s.x1;
  s.x1 = x;
  s.y2 = s.y1;
  s.y1 = y;
  return y;
}

class DenVoiceDspProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    const fs = sampleRate || 48000;
    this.fs = fs;
    this.alive = true;

    // Configurable parameters (updated live via postMessage).
    this.voiceIsolation = opts.voiceIsolation !== false;
    this.gateEnabled = opts.gateEnabled === true;
    this.gateThresholdDb = typeof opts.gateThresholdDb === 'number' ? clamp(opts.gateThresholdDb, -80, -20) : -50;
    this.autoGain = opts.autoGain !== false;
    // Flat by default (0 dB): boosting 3.2 kHz on top of neural denoising
    // accentuates metallic/sibilant artifacts and makes calls fatiguing.
    this.presenceDb = typeof opts.presenceDb === 'number' ? clamp(opts.presenceDb, -6, 6) : 0;

    // 15 ms lookahead delay line (720 samples @ 48 kHz).
    this.lookaheadLen = Math.max(1, Math.round(fs * 0.015));
    this.delayLine = new Float32Array(this.lookaheadLen);
    this.delayIdx = 0;

    // Sidechain speech-band filter (100 Hz – 4000 Hz) preserves vocal
    // fundamentals while ignoring sub-bass rumble and high-frequency hiss.
    this.scHpCoeff = makeHighpass(fs, 100, 0.7071);
    this.scLpCoeff = makeLowpass(fs, 4000, 0.7071);
    this.scHpState = createBiquadState();
    this.scLpState = createBiquadState();

    // Gentle vocal presence clarity EQ (peaking @ 3.2 kHz).
    this.eqCoeff = makePeaking(fs, 3200, 0.85, this.autoGain ? this.presenceDb : 0);
    this.eqState = createBiquadState();

    // Fast RMS envelope (15 ms time constant) on sidechain.
    this.envPower = 0;
    this.envAlpha = 1 - Math.exp(-1 / (fs * 0.015));

    // Adaptive near-field voice tracker (updated once per 128-sample quantum).
    const quantumSec = 128 / fs;
    this.nearFieldDb = -28; // Conservative starting assumption -> initial open threshold ~ -48 dBFS
    this.noiseFloorDb = -68;
    // Slow upward tracking (1.2 s) ensures a single loud laugh/cough doesn't
    // spike the threshold and force you to raise your voice on the next phrase.
    this.nearAttackAlpha = 1 - Math.exp(-quantumSec / 1.2);
    this.nearDecayAlpha = 1 - Math.exp(-quantumSec / 10.0);
    this.noiseUpAlpha = 1 - Math.exp(-quantumSec / 4.0);
    this.noiseDownAlpha = 1 - Math.exp(-quantumSec / 0.25);

    // Smooth gate / downward expander state machine.
    this.gateOpen = false;
    this.holdRemaining = 0;
    this.holdSamples = Math.round(fs * 0.35); // 350 ms hold carries naturally between words
    this.gateGain = 0;
    this.gateAttackAlpha = 1 - Math.exp(-1 / (fs * 0.006)); // 6 ms silky attack (inside 15 ms lookahead)
    this.gateReleaseAlpha = 1 - Math.exp(-1 / (fs * 0.28)); // 280 ms smooth natural decay

    // Gentle speech-only post-gate leveler (natural broadcast warmth, no pumping).
    this.agcGain = 1.0;
    this.agcTargetRms = Math.pow(10, -20 / 20); // -20 dBFS comfortable speech RMS
    this.agcAttackAlpha = 1 - Math.exp(-quantumSec / 0.25); // smooth pull-down
    this.agcReleaseAlpha = 1 - Math.exp(-quantumSec / 0.80); // gentle lift

    // Throttled meter telemetry (~15 Hz).
    this.meterCounter = 0;
    this.meterInterval = Math.round(fs / 15);
    this.meterPeakSq = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'destroy') {
        this.alive = false;
      } else if (msg.type === 'config') {
        if (typeof msg.voiceIsolation === 'boolean') this.voiceIsolation = msg.voiceIsolation;
        if (typeof msg.gateEnabled === 'boolean') this.gateEnabled = msg.gateEnabled;
        if (typeof msg.gateThresholdDb === 'number') this.gateThresholdDb = clamp(msg.gateThresholdDb, -80, -20);
        if (typeof msg.autoGain === 'boolean') {
          this.autoGain = msg.autoGain;
          this.eqCoeff = makePeaking(this.fs, 3200, 0.85, this.autoGain ? this.presenceDb : 0);
        }
        if (typeof msg.presenceDb === 'number') {
          this.presenceDb = clamp(msg.presenceDb, -6, 6);
          this.eqCoeff = makePeaking(this.fs, 3200, 0.85, this.autoGain ? this.presenceDb : 0);
        }
      }
    };

    this.port.postMessage({ type: 'ready' });
  }

  /** Soft-knee peak limiter: linear below 0.70 (-3.1 dBFS), smooth tanh ceiling at 0.92. */
  softLimit(x) {
    const abs = Math.abs(x);
    if (abs <= 0.7) return x;
    const knee = 0.22; // 0.70 + 0.22 = 0.92 max
    const shaped = 0.7 + knee * Math.tanh((abs - 0.7) / knee);
    return x < 0 ? -shaped : shaped;
  }

  currentThresholdDb() {
    if (this.gateEnabled) return this.gateThresholdDb;
    if (this.voiceIsolation) {
      const floorGuard = Math.max(-52, this.noiseFloorDb + 10);
      return clamp(this.nearFieldDb - 20, floorGuard, -28);
    }
    return MIN_DB;
  }

  process(inputs, outputs) {
    if (!this.alive) return false;
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;
    if (!input) {
      output.fill(0);
      return true;
    }

    const n = input.length;
    const gating = this.gateEnabled || this.voiceIsolation;

    // 1. Update sidechain envelope and determine per-quantum speech level.
    let blockEnergy = 0;
    for (let i = 0; i < n; i++) {
      const sc1 = stepBiquad(this.scHpCoeff, this.scHpState, input[i]);
      const sc2 = stepBiquad(this.scLpCoeff, this.scLpState, sc1);
      const sq = sc2 * sc2;
      this.envPower += this.envAlpha * (sq - this.envPower);
      blockEnergy += input[i] * input[i];
    }

    const sidechainRms = Math.sqrt(Math.max(0, this.envPower));
    const sidechainDb = toDb(sidechainRms);
    const rawRms = Math.sqrt(blockEnergy / n);
    const rawDb = toDb(rawRms);
    if (blockEnergy / n > this.meterPeakSq) this.meterPeakSq = blockEnergy / n;

    // 2. Adaptive near-field voice & room noise floor tracking.
    if (this.voiceIsolation) {
      const openEstimate = clamp(this.nearFieldDb - 20, Math.max(-52, this.noiseFloorDb + 10), -28);
      if (sidechainDb > openEstimate + 3 && sidechainDb > -48) {
        // Active close-mic speech: track the speaker's loudness smoothly.
        const alpha = sidechainDb > this.nearFieldDb ? this.nearAttackAlpha : this.nearDecayAlpha;
        this.nearFieldDb = clamp(this.nearFieldDb + alpha * (sidechainDb - this.nearFieldDb), -40, -14);
      } else if (sidechainDb < openEstimate - 4) {
        // Quiet segment: track ambient noise floor.
        const alpha = sidechainDb < this.noiseFloorDb ? this.noiseDownAlpha : this.noiseUpAlpha;
        this.noiseFloorDb = clamp(this.noiseFloorDb + alpha * (sidechainDb - this.noiseFloorDb), -78, -50);
      }
    }

    // 3. Gate open/hold/close decision with 7 dB hysteresis.
    const openDb = this.currentThresholdDb();
    const closeDb = openDb - 7;
    let activelySpeaking = false;

    if (!gating) {
      this.gateOpen = true;
      this.holdRemaining = this.holdSamples;
      activelySpeaking = sidechainDb > -52;
    } else if (sidechainDb >= openDb) {
      this.gateOpen = true;
      this.holdRemaining = this.holdSamples;
      activelySpeaking = true;
    } else if (this.gateOpen) {
      if (sidechainDb >= closeDb) {
        this.holdRemaining = this.holdSamples;
        activelySpeaking = true;
      } else if (this.holdRemaining > n) {
        this.holdRemaining -= n;
      } else {
        this.holdRemaining = 0;
        this.gateOpen = false;
      }
    }

    // 4. Gentle speech-only leveler (ONLY updates while primary speech is confirmed open!).
    if (this.autoGain) {
      if (activelySpeaking && rawDb > -50) {
        const desired = clamp(this.agcTargetRms / Math.max(rawRms, 1e-4), 0.6, 3.5);
        const alpha = desired < this.agcGain ? this.agcAttackAlpha : this.agcReleaseAlpha;
        this.agcGain += alpha * (desired - this.agcGain);
      }
    } else {
      // Smoothly return to unity gain when autoGain is off.
      this.agcGain += this.agcAttackAlpha * (1.0 - this.agcGain);
    }

    // 5. Per-sample lookahead delay, smooth gate/expander gain, AGC, optional EQ, and soft limiter.
    // Auto voice isolation uses a smooth -32 dB downward floor (0.025) so pauses
    // never slam into jarring digital vacuum silence while distant roommates are
    // still pushed below -70 dBFS; manual voice gate closes all the way to 0.
    const closedGain = this.gateEnabled ? 0.0 : 0.025;
    const targetGate = gating ? (this.gateOpen ? 1.0 : closedGain) : 1.0;
    const gateAlpha = targetGate > this.gateGain ? this.gateAttackAlpha : this.gateReleaseAlpha;
    const agcGain = this.agcGain;
    const useEq = this.autoGain && Math.abs(this.presenceDb) >= 0.05;

    for (let i = 0; i < n; i++) {
      // Push into lookahead ring and pull delayed sample.
      const delayed = this.delayLine[this.delayIdx];
      this.delayLine[this.delayIdx] = input[i];
      this.delayIdx++;
      if (this.delayIdx >= this.lookaheadLen) this.delayIdx = 0;

      // Smooth exponential gate/expander gain (zero hard steps).
      this.gateGain += gateAlpha * (targetGate - this.gateGain);
      const g = this.gateGain < 1e-4 && targetGate === 0 ? 0 : this.gateGain;

      let sample = delayed * g * agcGain;
      if (useEq) {
        sample = stepBiquad(this.eqCoeff, this.eqState, sample);
      }
      output[i] = this.softLimit(sample);
    }

    // 6. Throttled telemetry to UI meter (~15 Hz).
    this.meterCounter += n;
    if (this.meterCounter >= this.meterInterval) {
      const meterRms = Math.sqrt(this.meterPeakSq);
      const meterDb = toDb(meterRms);
      this.meterPeakSq = 0;
      this.meterCounter = 0;
      this.port.postMessage({
        type: 'meter',
        level: clamp((meterDb + 80) / 60, 0, 1),
        dbfs: meterDb,
        thresholdDb: openDb,
        gateOpen: this.gateOpen,
        gating,
      });
    }

    return true;
  }
}

registerProcessor('den-voice-dsp-processor', DenVoiceDspProcessor);
