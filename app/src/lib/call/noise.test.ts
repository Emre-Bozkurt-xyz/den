/**
 * Signal-processing tests for Den's call audio worklets (`voiceDspWorklet.js`
 * and `deepFilterWorklet.js`).
 *
 * Runs the EXACT worklet files in Node using a lightweight AudioWorkletProcessor
 * harness so we verify real DeepFilterNet3 WASM denoising, adaptive near-field
 * voice isolation (roommate suppression), 15 ms lookahead onset preservation,
 * speech-only AGC, soft peak limiting, and clickless startup fade-in.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, test } from 'node:test';

const SAMPLE_RATE = 48_000;
const QUANTUM = 128;

interface HarnessPort {
  onmessage: ((ev: { data: unknown }) => void) | null;
  postMessage: (data: unknown) => void;
  sendToWorklet: (data: unknown) => void;
  messages: unknown[];
}

interface WorkletInstance {
  port: HarnessPort;
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
}

function loadWorkletClass(workletPath: string): {
  name: string;
  Ctor: new (options?: { processorOptions?: Record<string, unknown> }) => WorkletInstance;
} {
  const code = fs.readFileSync(workletPath, 'utf8');
  let registeredName = '';
  let RegisteredCtor: (new (options?: { processorOptions?: Record<string, unknown> }) => WorkletInstance) | null = null;

  class FakeAudioWorkletProcessor {
    port: HarnessPort;
    constructor() {
      const messages: unknown[] = [];
      const port: HarnessPort = {
        onmessage: null,
        messages,
        postMessage(data: unknown) {
          messages.push(structuredClone(data));
        },
        sendToWorklet(data: unknown) {
          port.onmessage?.({ data });
        },
      };
      this.port = port;
    }
  }

  const sandbox = {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor(name: string, ctor: new (options?: { processorOptions?: Record<string, unknown> }) => WorkletInstance) {
      registeredName = name;
      RegisteredCtor = ctor;
    },
    sampleRate: SAMPLE_RATE,
    Float32Array,
    Uint8Array,
    Math,
    WebAssembly,
    TextDecoder,
    performance,
    crypto: globalThis.crypto,
    console,
    Error,
  };
  vm.runInNewContext(code, sandbox, { filename: workletPath });
  assert.ok(RegisteredCtor, `expected registerProcessor in ${workletPath}`);
  return { name: registeredName, Ctor: RegisteredCtor };
}

function rms(buf: Float32Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i]! * buf[i]!;
  return Math.sqrt(s / buf.length);
}

function toDb(v: number): number {
  return v > 1e-10 ? 20 * Math.log10(v) : -100;
}

/** Generate a speech-like modulated harmonic tone at a target RMS level in dBFS. */
function makeVoiceSignal(numSamples: number, targetDb: number, startSample = 0): Float32Array {
  const out = new Float32Array(numSamples);
  let phase = 0;
  for (let i = 0; i < numSamples; i++) {
    const t = (startSample + i) / SAMPLE_RATE;
    const f0 = 155 + 55 * Math.sin(2 * Math.PI * 3.1 * t);
    phase += (2 * Math.PI * f0) / SAMPLE_RATE;
    const env = 0.65 + 0.35 * Math.sin(2 * Math.PI * 4.2 * t);
    out[i] =
      env *
      (0.5 * Math.sin(phase) +
        0.35 * Math.sin(2 * phase) +
        0.25 * Math.sin(3 * phase) +
        0.15 * Math.sin(5 * phase) +
        0.08 * Math.sin(8 * phase));
  }
  const currentRms = rms(out);
  const scale = Math.pow(10, targetDb / 20) / (currentRms || 1);
  for (let i = 0; i < numSamples; i++) out[i] = out[i]! * scale;
  return out;
}

function runBlocks(proc: WorkletInstance, input: Float32Array): Float32Array {
  const out = new Float32Array(input.length);
  const inBlock = new Float32Array(QUANTUM);
  const outBlock = new Float32Array(QUANTUM);
  for (let off = 0; off + QUANTUM <= input.length; off += QUANTUM) {
    inBlock.set(input.subarray(off, off + QUANTUM));
    outBlock.fill(0);
    proc.process([[inBlock]], [[outBlock]]);
    out.set(outBlock, off);
  }
  return out;
}

const workletsDir = path.resolve(import.meta.dirname, 'worklets');

describe('voiceDspWorklet', () => {
  const { name, Ctor } = loadWorkletClass(path.join(workletsDir, 'voiceDspWorklet.js'));

  test('registers under den-voice-dsp-processor and emits ready', () => {
    assert.equal(name, 'den-voice-dsp-processor');
    const proc = new Ctor({ processorOptions: { voiceIsolation: true, autoGain: true } });
    assert.deepEqual(proc.port.messages[0], { type: 'ready' });
  });

  test('adaptive voice isolation passes close & relaxed speech and suppresses distant roommate speech', () => {
    const proc = new Ctor({
      processorOptions: { voiceIsolation: true, gateEnabled: false, autoGain: false },
    });

    // 1. User talks close to the mic (-18 dBFS) for 1.5s so near-field tracker locks on.
    const closeSpeech = makeVoiceSignal(Math.round(SAMPLE_RATE * 1.5), -18);
    const closeOut = runBlocks(proc, closeSpeech);
    const closeTailDb = toDb(rms(closeOut.subarray(Math.round(SAMPLE_RATE * 0.2))));
    assert.ok(closeTailDb > -22, `expected close speech to pass cleanly, got ${closeTailDb.toFixed(1)} dBFS`);

    // 2. Relaxed/quieter close speech (-34 dBFS) still opens effortlessly.
    const relaxedSpeech = makeVoiceSignal(Math.round(SAMPLE_RATE * 0.4), -34);
    const relaxedOut = runBlocks(proc, relaxedSpeech);
    const relaxedTailDb = toDb(rms(relaxedOut.subarray(Math.round(SAMPLE_RATE * 0.1))));
    assert.ok(relaxedTailDb > -38, `expected relaxed speech (-34 dBFS) to pass cleanly, got ${relaxedTailDb.toFixed(1)} dBFS`);

    // 3. User pauses for 1.5s (past 350 ms hold + 280 ms release so expander settles).
    const pause = new Float32Array(Math.round(SAMPLE_RATE * 1.5));
    runBlocks(proc, pause);

    // 4. Roommate talks across the room (-46 dBFS, 28 dB quieter than user) for 0.6s.
    const roommate = makeVoiceSignal(Math.round(SAMPLE_RATE * 0.6), -46);
    const roommateOut = runBlocks(proc, roommate);
    const roommateDb = toDb(rms(roommateOut));
    assert.ok(roommateDb < -70, `expected distant roommate (-46 dBFS) to be suppressed below -70 dBFS, got ${roommateDb.toFixed(1)} dBFS`);
  });

  test('15 ms lookahead opens gate BEFORE speech onset arrives (no clipped first syllables)', () => {
    const proc = new Ctor({
      processorOptions: { voiceIsolation: false, gateEnabled: true, gateThresholdDb: -35, autoGain: false },
    });
    // Start in silence so gate is closed.
    runBlocks(proc, new Float32Array(Math.round(SAMPLE_RATE * 0.1)));

    // Sudden speech onset (-18 dBFS). Delayed by 720 samples (15 ms), so the onset
    // should appear at sample 720 at near full gain (gate attacks in 4 ms).
    const speech = makeVoiceSignal(Math.round(SAMPLE_RATE * 0.2), -18);
    const out = runBlocks(proc, speech);
    const onsetSliceIn = speech.subarray(0, 480); // first 10 ms of speech
    const onsetSliceOut = out.subarray(720, 720 + 480); // same 10 ms after 15 ms lookahead
    const ratio = rms(onsetSliceOut) / rms(onsetSliceIn);
    assert.ok(ratio > 0.85, `expected >=85% of first 10 ms onset preserved by lookahead, got ${(ratio * 100).toFixed(1)}%`);
  });

  test('speech-only AGC levels quiet speech up without ever boosting silence', () => {
    const proc = new Ctor({
      processorOptions: { voiceIsolation: true, gateEnabled: false, autoGain: true, presenceDb: 0 },
    });

    // Long silence first — AGC must not pump gain during silence.
    const quietRoom = makeVoiceSignal(Math.round(SAMPLE_RATE * 1.0), -58);
    const quietOut = runBlocks(proc, quietRoom);
    assert.ok(toDb(rms(quietOut)) < -70, 'quiet background must stay gated and unboosted');

    // Quiet close-mic speaker at -28 dBFS for 2.0s -> AGC lifts smoothly toward -20 dBFS.
    const quietVoice = makeVoiceSignal(Math.round(SAMPLE_RATE * 2.0), -28);
    const leveledOut = runBlocks(proc, quietVoice);
    const tailDb = toDb(rms(leveledOut.subarray(Math.round(SAMPLE_RATE * 1.4))));
    assert.ok(tailDb > -24 && tailDb < -17, `expected quiet speech (-28 dBFS) leveled near -20 dBFS, got ${tailDb.toFixed(1)} dBFS`);
  });

  test('soft peak limiter caps hot transients below 0.92 (no digital clipping)', () => {
    const proc = new Ctor({
      processorOptions: { voiceIsolation: false, gateEnabled: false, autoGain: false },
    });
    const hot = new Float32Array(4096);
    for (let i = 0; i < hot.length; i++) hot[i] = 1.6 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
    const out = runBlocks(proc, hot);
    let peak = 0;
    for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]!));
    assert.ok(peak <= 0.925 && peak > 0.8, `expected soft limiter ceiling ~0.92, got ${peak.toFixed(4)}`);
  });

  test('live config postMessage updates manual gate threshold without restart', () => {
    const proc = new Ctor({
      processorOptions: { voiceIsolation: false, gateEnabled: true, gateThresholdDb: -25, autoGain: false },
    });
    // -32 dBFS speech is blocked at -25 dB threshold.
    const speech = makeVoiceSignal(Math.round(SAMPLE_RATE * 0.3), -32);
    assert.ok(toDb(rms(runBlocks(proc, speech))) < -60);

    // Lower threshold live to -40 dB -> same speech now passes cleanly.
    proc.port.sendToWorklet({ type: 'config', gateEnabled: true, gateThresholdDb: -40 });
    const passed = runBlocks(proc, speech);
    assert.ok(toDb(rms(passed.subarray(Math.round(SAMPLE_RATE * 0.05)))) > -36);

    // Destroy stops the processor cleanly.
    proc.port.sendToWorklet({ type: 'destroy' });
    const alive = proc.process([[new Float32Array(QUANTUM)]], [[new Float32Array(QUANTUM)]]);
    assert.equal(alive, false);
  });
});

describe('deepFilterWorklet (real 48 kHz DeepFilterNet3 WASM)', () => {
  const { name, Ctor } = loadWorkletClass(path.join(workletsDir, 'deepFilterWorklet.js'));
  const resolvedWasmPath = createRequire(import.meta.url).resolve('@lofcz/deepfilternet-web/df_bg.wasm');

  test('loads DeepFilterNet3 WASM, strips noise, preserves speech, zero ring underruns, and frees on destroy', () => {
    assert.equal(name, 'den-deepfilter-processor');
    const wasmModule = new WebAssembly.Module(fs.readFileSync(resolvedWasmPath));
    const proc = new Ctor({
      processorOptions: { wasmModule, attenuationLimit: 30, postFilterBeta: 0 },
    });

    assert.deepEqual(proc.port.messages[0], { type: 'ready', frameLength: 480 });

    // 1. Feed white noise -> 30 dB attenuation limit should drop it >=24 dB cleanly.
    const noise = new Float32Array(SAMPLE_RATE); // 1 second
    let seed = 1234567;
    for (let i = 0; i < noise.length; i++) {
      seed = (seed * 16807) % 2147483647;
      noise[i] = ((seed / 2147483647) * 2 - 1) * 0.06;
    }
    const noiseInDb = toDb(rms(noise));
    const noiseOut = runBlocks(proc, noise);
    const noiseTailDb = toDb(rms(noiseOut.subarray(Math.round(SAMPLE_RATE * 0.5))));
    assert.ok(
      noiseInDb - noiseTailDb >= 24,
      `expected DeepFilterNet3 (attenLim=30) to cut white noise by >=24 dB, got ${(noiseInDb - noiseTailDb).toFixed(1)} dB`,
    );

    // 2. Feed normal modulated vocal speech -> preserved cleanly with zero zero-block underruns.
    const speech = makeVoiceSignal(Math.round(SAMPLE_RATE * 0.8), -18);
    const speechOut = runBlocks(proc, speech);
    const speechTailDb = toDb(rms(speechOut.subarray(Math.round(SAMPLE_RATE * 0.3))));
    assert.ok(speechTailDb > -23, `expected DeepFilterNet3 to preserve normal speech, got ${speechTailDb.toFixed(1)} dBFS`);
    for (let off = Math.round(SAMPLE_RATE * 0.1); off + QUANTUM <= speechOut.length; off += QUANTUM) {
      assert.ok(rms(speechOut.subarray(off, off + QUANTUM)) > 1e-4, `unexpected silent underrun block at sample ${off}`);
    }

    // 3. Destroy frees WASM state and stops processing.
    proc.port.sendToWorklet({ type: 'destroy' });
    const alive = proc.process([[new Float32Array(QUANTUM)]], [[new Float32Array(QUANTUM)]]);
    assert.equal(alive, false);
  });

  test('constant +8 dB pre-gain keeps relaxed mic speech (-42 dBFS) cleanly above DF3 cutoff', () => {
    const wasmModule = new WebAssembly.Module(fs.readFileSync(resolvedWasmPath));
    const proc = new Ctor({
      processorOptions: { wasmModule, attenuationLimit: 30, postFilterBeta: 0 },
    });
    const softSpeech = makeVoiceSignal(Math.round(SAMPLE_RATE * 0.8), -42);
    const softOut = runBlocks(proc, softSpeech);
    const softTailDb = toDb(rms(softOut.subarray(Math.round(SAMPLE_RATE * 0.3))));
    assert.ok(softTailDb > -48, `expected soft speech (-42 dBFS) to survive DF3 above cutoff, got ${softTailDb.toFixed(1)} dBFS`);
    proc.port.sendToWorklet({ type: 'destroy' });
  });
});
