/**
 * Microphone processing for calls (docs/CALLS.md §5).
 *
 *   mic track ─▶ [80 Hz HPF] ─▶ [DeepFilterNet3 | RNNoise] ─▶ [Voice DSP] ─▶ [fade gain] ─▶ processed track ─▶ LiveKit
 *
 * Echo cancellation is NOT here: the browser applies it inside getUserMedia,
 * which is the only place it can run — before anything else touches the
 * signal. Browser AGC IS turned off for ML modes so it cannot amplify room
 * noise or a distant roommate before suppression and voice isolation; our
 * Voice DSP stage runs a speech-only post-gate leveler instead.
 *
 * Every WASM binary and worklet module is bundled by Vite and served by Den
 * itself (CLAUDE.md invariant 10 — no CDN, no third-party fetch).
 *
 * Failure policy: never a silent mic. If DeepFilterNet3 fails (no WASM SIMD,
 * OOM, non-48 kHz AudioContext) or reports sustained CPU overload, the caller
 * steps down cleanly (Max → High → Standard). If a worklet dies silently while
 * input is audible, `onSilentOutput` fires so the caller falls back too.
 */
// Types only: this module also backs the Settings mic test, which must not
// drag livekit-client into the main bundle.
import type { AudioProcessorOptions, Track, TrackProcessor } from 'livekit-client';
import { RnnoiseWorkletNode, loadRnnoise } from '@sapphi-red/web-noise-suppressor';
import rnnoiseWorkletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import rnnoiseSimdWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import deepFilterWasmUrl from '@lofcz/deepfilternet-web/df_bg.wasm?url';
import deepFilterWorkletUrl from './worklets/deepFilterWorklet.js?url&no-inline';
import voiceDspWorkletUrl from './worklets/voiceDspWorklet.js?url&no-inline';

export type SuppressorKind = 'rnnoise' | 'deepfilter';

export interface MeterSample {
  /** 0..1 normalized level (~ -80..-20 dBFS). */
  level: number;
  /** Pre-gate, post-suppressor RMS in dBFS. */
  dbfs: number;
  /** Currently active gate open threshold in dBFS (manual or auto-tracked). */
  thresholdDb: number;
  /** Whether the voice gate is currently open. */
  gateOpen: boolean;
  /** Whether gating (auto voice isolation or manual gate) is active. */
  gating: boolean;
}

export interface ProcessorConfig {
  suppressor: SuppressorKind | null;
  /** Automatic near-field voice isolation (suppresses distant background voices). */
  voiceIsolation: boolean;
  /** Explicit manual voice gate override. */
  gate: { thresholdDb: number } | null;
  /** Post-gate speech-only leveler + gentle clarity EQ (on when browser AGC is off). */
  autoGain: boolean;
  /** The graph built but emits only silence while input is audible. */
  onSilentOutput?: () => void;
  /** DeepFilterNet3 sustained >85% of frame budget (step down to RNNoise). */
  onOverload?: (avgMs: number) => void;
  /** Live post-suppressor meter telemetry (~15 Hz). */
  onMeter?: (sample: MeterSample) => void;
}

/** Both DeepFilterNet3 and RNNoise require 48 kHz. */
export const AUDIO_SAMPLE_RATE = 48_000;

/** Minimal valid WASM SIMD module to probe 128-bit SIMD support synchronously. */
const WASM_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

let simdCache: boolean | null = null;

/** DeepFilterNet3's WASM binary is compiled with +simd128 (Chrome 91+, Firefox 89+, Safari 16.4+). */
export function wasmSimdSupported(): boolean {
  if (simdCache !== null) return simdCache;
  try {
    simdCache = typeof WebAssembly !== 'undefined' && WebAssembly.validate(WASM_SIMD_PROBE);
  } catch {
    simdCache = false;
  }
  return simdCache;
}

/** Can this browser run the worklet pipeline at all? */
export function processingSupported(): boolean {
  return typeof AudioWorkletNode !== 'undefined' && typeof WebAssembly !== 'undefined';
}

/** Can this browser run DeepFilterNet3 (Max mode)? */
export function deepFilterSupported(): boolean {
  return processingSupported() && wasmSimdSupported();
}

let rnnoiseBinary: Promise<ArrayBuffer> | null = null;
let deepFilterModule: Promise<WebAssembly.Module> | null = null;

function rnnoiseWasm(): Promise<ArrayBuffer> {
  rnnoiseBinary ??= loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl }).catch((e: unknown) => {
    rnnoiseBinary = null; // let a later attempt retry the fetch
    throw e;
  });
  return rnnoiseBinary;
}

function deepFilterWasmModule(): Promise<WebAssembly.Module> {
  if (!wasmSimdSupported()) return Promise.reject(new Error('WebAssembly SIMD is not supported'));
  deepFilterModule ??= (async () => {
    const res = await fetch(deepFilterWasmUrl, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(`DeepFilterNet3 WASM fetch failed (${res.status})`);
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        return await WebAssembly.compileStreaming(res.clone());
      } catch {
        // Fallback when dev proxy or server omits application/wasm MIME type.
      }
    }
    return WebAssembly.compile(await res.arrayBuffer());
  })().catch((e: unknown) => {
    deepFilterModule = null;
    throw e;
  });
  return deepFilterModule;
}

/** Warm the WASM cache (e.g. when joining a call) so init or switching modes
 *  doesn't wait on a cold download. Failures are ignored here — `init` surfaces them. */
export function prefetchSuppressor(kind: SuppressorKind): void {
  if (kind === 'deepfilter') {
    if (deepFilterSupported()) void deepFilterWasmModule().catch(() => undefined);
    return;
  }
  void rnnoiseWasm().catch(() => undefined);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function waitForWorkletReady(node: AudioWorkletNode, label: string, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      node.port.removeEventListener('message', onMsg);
      reject(new Error(`${label} worklet timed out during initialization`));
    }, timeoutMs);
    const onMsg = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; message?: string } | undefined;
      if (!data || (data.type !== 'ready' && data.type !== 'error')) return;
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      node.port.removeEventListener('message', onMsg);
      if (data.type === 'ready') resolve();
      else reject(new Error(data.message || `${label} worklet failed to initialize`));
    };
    node.port.addEventListener('message', onMsg);
    node.port.start();
  });
}

export class DenAudioProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  readonly name = 'den-audio';
  processedTrack?: MediaStreamTrack;

  private config: ProcessorConfig;
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private hpf: BiquadFilterNode | null = null;
  private suppressor: RnnoiseWorkletNode | AudioWorkletNode | null = null;
  private suppressorKind: SuppressorKind | null = null;
  private voiceDsp: AudioWorkletNode | null = null;
  private outputGain: GainNode | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private watchdog: number | null = null;
  private loadedModules = new Set<string>();
  private meterListener: ((sample: MeterSample) => void) | null = null;
  private reconfiguring: Promise<void> = Promise.resolve();
  private destroyed = false;

  constructor(config: ProcessorConfig) {
    this.config = { ...config };
    this.meterListener = config.onMeter ?? null;
  }

  async init(opts: AudioProcessorOptions): Promise<void> {
    this.destroyed = false;
    await this.buildOrClean(opts.track);
  }

  async restart(opts: AudioProcessorOptions): Promise<void> {
    await this.teardown();
    this.destroyed = false;
    await this.buildOrClean(opts.track);
  }

  /** Non-LiveKit use (the Settings mic test): process `track`, return the
   *  processed output. `destroy()` when done. */
  async process(track: MediaStreamTrack): Promise<MediaStreamTrack> {
    this.destroyed = false;
    await this.buildOrClean(track);
    return this.processedTrack!;
  }

  /** Subscribe or replace the live telemetry listener (e.g. CallSettingsPanel). */
  setMeterListener(cb: ((sample: MeterSample) => void) | null): void {
    this.meterListener = cb;
  }

  /** Smoothly ramp output audio to silence before unpublishing or tearing down. */
  async fadeOut(durationMs = 30): Promise<void> {
    const ctx = this.ctx;
    const gain = this.outputGain;
    if (!ctx || !gain || ctx.state !== 'running') return;
    const now = ctx.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(0, now + durationMs / 1000);
    await sleep(durationMs + 8);
  }

  private fadeIn(durationMs = 35): void {
    const ctx = this.ctx;
    const gain = this.outputGain;
    if (!ctx || !gain || ctx.state === 'closed') return;
    const now = ctx.currentTime;
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(1, now + durationMs / 1000);
  }

  /**
   * Update processor settings LIVE inside the existing AudioContext with zero
   * clicks and zero track republishing.
   *
   * - DSP-only changes (voice isolation, manual gate, threshold, autoGain) are
   *   posted straight to the Voice DSP worklet with 0 ms audio interruption.
   * - Suppressor swaps (e.g. High ↔ Max) pre-load WASM while audio keeps
   *   playing, then fade out 25 ms → swap node → fade in 35 ms.
   */
  reconfigure(patch: Partial<ProcessorConfig>): Promise<void> {
    const run = async () => {
      if (this.destroyed || !this.ctx || !this.hpf || !this.voiceDsp) {
        this.config = { ...this.config, ...patch };
        return;
      }
      const next: ProcessorConfig = { ...this.config, ...patch };
      const suppressorChanged = next.suppressor !== this.suppressorKind;
      this.config = next;
      if (patch.onMeter !== undefined) this.meterListener = patch.onMeter ?? null;

      if (!suppressorChanged) {
        this.postDspConfig(next);
        return;
      }

      const ctx = this.ctx;
      const hpf = this.hpf;
      const voiceDsp = this.voiceDsp;

      // 1. Pre-load WASM + worklet module while current audio keeps playing smoothly.
      const prepared = await this.prepareSuppressor(ctx, next.suppressor);
      if (this.destroyed || this.ctx !== ctx) return;

      // 2. Smoothly fade out to zero before touching the graph.
      await this.fadeOut(25);
      if (this.destroyed || this.ctx !== ctx) return;

      // 3. Tear down old suppressor node cleanly.
      this.stopWatchdog();
      try {
        hpf.disconnect();
        this.suppressor?.disconnect();
      } catch {
        // Already disconnected.
      }
      this.destroySuppressorNode(this.suppressor);
      this.suppressor = null;
      this.suppressorKind = null;

      // 4. Wire new suppressor (or direct bypass) and sync Voice DSP parameters.
      if (prepared) {
        const node = await this.createSuppressorNode(ctx, prepared);
        if (this.destroyed || this.ctx !== ctx) {
          this.destroySuppressorNode(node);
          return;
        }
        this.suppressor = node;
        this.suppressorKind = prepared.kind;
        hpf.connect(node);
        node.connect(voiceDsp);
      } else {
        hpf.connect(voiceDsp);
      }

      this.postDspConfig(next);
      if (this.suppressor && this.source) this.startWatchdog(ctx, this.source, this.suppressor);

      // 5. Fade smoothly back in.
      this.fadeIn(35);
    };

    const nextChain = this.reconfiguring.then(run, run);
    this.reconfiguring = nextChain.catch(() => undefined);
    return nextChain;
  }

  /** A half-built graph must not leak a running AudioContext. */
  private async buildOrClean(track: MediaStreamTrack): Promise<void> {
    try {
      await this.build(track);
    } catch (err) {
      await this.teardown();
      throw err;
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    await this.teardown();
  }

  private async ensureModule(ctx: AudioContext, url: string): Promise<void> {
    if (this.loadedModules.has(url)) return;
    await ctx.audioWorklet.addModule(url);
    this.loadedModules.add(url);
  }

  private async prepareSuppressor(
    ctx: AudioContext,
    kind: SuppressorKind | null,
  ): Promise<{ kind: 'rnnoise'; wasmBinary: ArrayBuffer } | { kind: 'deepfilter'; wasmModule: WebAssembly.Module } | null> {
    if (!kind) return null;
    if (kind === 'deepfilter') {
      const [wasmModule] = await Promise.all([deepFilterWasmModule(), this.ensureModule(ctx, deepFilterWorkletUrl)]);
      return { kind: 'deepfilter', wasmModule };
    }
    const [wasmBinary] = await Promise.all([rnnoiseWasm(), this.ensureModule(ctx, rnnoiseWorkletUrl)]);
    return { kind: 'rnnoise', wasmBinary };
  }

  private async createSuppressorNode(
    ctx: AudioContext,
    prepared: { kind: 'rnnoise'; wasmBinary: ArrayBuffer } | { kind: 'deepfilter'; wasmModule: WebAssembly.Module },
  ): Promise<RnnoiseWorkletNode | AudioWorkletNode> {
    if (prepared.kind === 'deepfilter') {
      const node = new AudioWorkletNode(ctx, 'den-deepfilter-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: {
          wasmModule: prepared.wasmModule,
          // 30 dB removes ~97% of background noise while keeping voice natural
          // and warm (100 dB brick-walls into metallic/robotic vocoder artifacts).
          attenuationLimit: 30,
          postFilterBeta: 0,
        },
      });
      await waitForWorkletReady(node, 'DeepFilterNet3');
      node.port.addEventListener('message', (ev: MessageEvent) => {
        const msg = ev.data as { type?: string; avgMs?: number } | undefined;
        if (msg?.type === 'overloaded' && typeof msg.avgMs === 'number') {
          this.config.onOverload?.(msg.avgMs);
        }
      });
      return node;
    }

    const node = new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: prepared.wasmBinary });
    // RNNoise instantiates its tiny ~155 KB WASM asynchronously in the worklet;
    // yield a brief tick so its first frames are ready before the fade-in begins.
    await sleep(30);
    return node;
  }

  private destroySuppressorNode(node: RnnoiseWorkletNode | AudioWorkletNode | null): void {
    if (!node) return;
    try {
      if ('destroy' in node && typeof node.destroy === 'function') {
        node.destroy();
      } else {
        node.port.postMessage({ type: 'destroy' });
      }
    } catch {
      // Ignore already-closed port.
    }
  }

  private postDspConfig(cfg: ProcessorConfig): void {
    if (!this.voiceDsp) return;
    this.voiceDsp.port.postMessage({
      type: 'config',
      voiceIsolation: cfg.voiceIsolation,
      gateEnabled: cfg.gate !== null,
      gateThresholdDb: cfg.gate?.thresholdDb ?? -50,
      autoGain: cfg.autoGain,
      presenceDb: 0,
    });
  }

  private async build(track: MediaStreamTrack): Promise<void> {
    if (!processingSupported()) throw new Error('AudioWorklet unavailable');
    const cfg = this.config;

    // 'balanced' (~15-20 ms hardware buffer) absorbs the 1-in-4 quantum CPU
    // burst of 480-sample neural frames without micro-underruns during calls.
    const ctx = new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE, latencyHint: 'balanced' });
    this.ctx = ctx;
    this.loadedModules.clear();

    if (cfg.suppressor && ctx.sampleRate !== AUDIO_SAMPLE_RATE) {
      throw new Error(`AudioContext refused 48 kHz (got ${ctx.sampleRate})`);
    }
    // A context created after the tap that started the call may begin
    // suspended (iOS especially). WebKit lets it run while capture is live.
    if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);

    // Load Voice DSP worklet + selected neural suppressor in parallel.
    const [prepared] = await Promise.all([
      this.prepareSuppressor(ctx, cfg.suppressor),
      this.ensureModule(ctx, voiceDspWorkletUrl),
    ]);
    if (this.destroyed) throw new Error('Processor destroyed during init');

    // Firefox throws here when the track's rate differs from the context's;
    // the caller's fallback (browser suppression) covers it.
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    this.source = source;

    // 80 Hz 2nd-order Butterworth high-pass strips DC offset, desk thumps, and
    // AC hum before neural inference (improves headroom & removes low pops).
    const hpf = ctx.createBiquadFilter();
    hpf.type = 'highpass';
    hpf.frequency.value = 80;
    hpf.Q.value = 0.7071;
    this.hpf = hpf;
    source.connect(hpf);

    let tail: AudioNode = hpf;

    if (prepared) {
      const node = await this.createSuppressorNode(ctx, prepared);
      if (this.destroyed) {
        this.destroySuppressorNode(node);
        throw new Error('Processor destroyed during init');
      }
      this.suppressor = node;
      this.suppressorKind = prepared.kind;
      tail.connect(node);
      tail = node;
    }

    const voiceDsp = new AudioWorkletNode(ctx, 'den-voice-dsp-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: {
        voiceIsolation: cfg.voiceIsolation,
        gateEnabled: cfg.gate !== null,
        gateThresholdDb: cfg.gate?.thresholdDb ?? -50,
        autoGain: cfg.autoGain,
        presenceDb: 0,
      },
    });
    await waitForWorkletReady(voiceDsp, 'VoiceDSP');
    voiceDsp.port.addEventListener('message', (ev: MessageEvent) => {
      const msg = ev.data as ({ type?: string } & Partial<MeterSample>) | undefined;
      if (msg?.type === 'meter' && typeof msg.level === 'number') {
        this.meterListener?.({
          level: msg.level,
          dbfs: msg.dbfs ?? -100,
          thresholdDb: msg.thresholdDb ?? -100,
          gateOpen: msg.gateOpen ?? true,
          gating: msg.gating ?? false,
        });
      }
    });
    this.voiceDsp = voiceDsp;
    tail.connect(voiceDsp);
    tail = voiceDsp;

    // Output fade gate starts silent (0) and ramps smoothly to 1 once wired,
    // eliminating startup clicks/pops when attaching or swapping modes.
    const outputGain = ctx.createGain();
    outputGain.gain.setValueAtTime(0, ctx.currentTime);
    this.outputGain = outputGain;
    tail.connect(outputGain);

    const dest = ctx.createMediaStreamDestination();
    this.dest = dest;
    outputGain.connect(dest);
    const out = dest.stream.getAudioTracks()[0];
    if (!out) throw new Error('no processed track');
    this.processedTrack = out;

    this.fadeIn(35);

    if (this.suppressor) this.startWatchdog(ctx, source, this.suppressor);
  }

  /**
   * Compare input and suppressor output loudness for the first few seconds. A
   * suppressor that loaded but never processes outputs exact zeros; real
   * suppression never does while someone is talking. Watches the suppressor's
   * own output (before the voice gate, which is supposed to silence pauses).
   */
  private startWatchdog(ctx: AudioContext, input: AudioNode, watchNode: AudioNode): void {
    this.stopWatchdog();
    const inA = ctx.createAnalyser();
    const outA = ctx.createAnalyser();
    inA.fftSize = outA.fftSize = 2048;
    input.connect(inA);
    watchNode.connect(outA);
    const inBuf = new Float32Array(inA.fftSize);
    const outBuf = new Float32Array(outA.fftSize);
    let loudInputs = 0;
    let silentOutputs = 0;
    let ticks = 0;
    const rms = (b: Float32Array) => {
      let s = 0;
      for (let i = 0; i < b.length; i++) s += b[i]! * b[i]!;
      return Math.sqrt(s / b.length);
    };
    this.watchdog = window.setInterval(() => {
      ticks++;
      inA.getFloatTimeDomainData(inBuf);
      outA.getFloatTimeDomainData(outBuf);
      if (rms(inBuf) > 0.01) {
        loudInputs++;
        if (rms(outBuf) === 0) silentOutputs++;
      }
      // ~3s of audible input, every sample of output dead: broken.
      if (loudInputs >= 12 && silentOutputs === loudInputs) {
        this.stopWatchdog();
        this.config.onSilentOutput?.();
        return;
      }
      if (ticks > 120 || (loudInputs >= 12 && silentOutputs < loudInputs)) this.stopWatchdog();
    }, 250);
  }

  private stopWatchdog(): void {
    if (this.watchdog !== null) window.clearInterval(this.watchdog);
    this.watchdog = null;
  }

  private async teardown(): Promise<void> {
    this.stopWatchdog();
    try {
      this.source?.disconnect();
      this.hpf?.disconnect();
      this.suppressor?.disconnect();
      this.voiceDsp?.disconnect();
      this.outputGain?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.destroySuppressorNode(this.suppressor);
    try {
      this.voiceDsp?.port.postMessage({ type: 'destroy' });
    } catch {
      // Ignore already-closed port.
    }
    this.processedTrack?.stop();
    this.processedTrack = undefined;
    this.source = this.hpf = this.suppressor = this.voiceDsp = this.outputGain = this.dest = null;
    this.suppressorKind = null;
    this.loadedModules.clear();
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') await ctx.close().catch(() => undefined);
  }
}

/** A live input-level meter for a mic track (0..1, ~dBFS-mapped). Used when no
 *  DenAudioProcessor is active (Standard / Original sound). Returns a stop function. */
export function meterTrack(track: MediaStreamTrack, onLevel: (level: number, dbfs: number) => void): () => void {
  const ctx = new AudioContext();
  if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
  const src = ctx.createMediaStreamSource(new MediaStream([track]));
  const an = ctx.createAnalyser();
  an.fftSize = 1024;
  src.connect(an);
  const buf = new Float32Array(an.fftSize);
  let raf = 0;
  const loop = () => {
    an.getFloatTimeDomainData(buf);
    let s = 0;
    for (let i = 0; i < buf.length; i++) s += buf[i]! * buf[i]!;
    const r = Math.sqrt(s / buf.length);
    const db = r > 0 ? 20 * Math.log10(r) : -100;
    onLevel(Math.min(1, Math.max(0, (db + 80) / 60)), db);
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  return () => {
    cancelAnimationFrame(raf);
    src.disconnect();
    void ctx.close().catch(() => undefined);
  };
}
