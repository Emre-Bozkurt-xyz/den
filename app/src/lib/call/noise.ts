/**
 * Microphone processing for calls (docs/CALLS.md §5).
 *
 *   mic track ─▶ [RNNoise | GTCRN] ─▶ [voice gate] ─▶ processed track ─▶ LiveKit
 *
 * Echo cancellation is NOT here: the browser applies it inside getUserMedia,
 * which is the only place it can run — before anything else touches the
 * signal. This stage sees an already echo-cancelled mic.
 *
 * Every WASM binary and worklet module is bundled by Vite and served by Den
 * itself (CLAUDE.md invariant 10 — no CDN, no third-party fetch).
 *
 * Failure policy: never a silent mic. If the graph can't be built (no
 * AudioWorklet, WASM refused, a context that won't run at 48 kHz) `init`
 * throws and the caller republishes with the browser's own suppression. If it
 * builds but produces only silence while the mic clearly isn't silent (a
 * worklet that died after construction), `onSilentOutput` fires so the caller
 * can do the same.
 */
// Types only: this module also backs the Settings mic test, which must not
// drag livekit-client into the main bundle.
import type { AudioProcessorOptions, Track, TrackProcessor } from 'livekit-client';
import { GtcrnWorkletNode, NoiseGateWorkletNode, RnnoiseWorkletNode, loadGtcrn, loadRnnoise } from '@sapphi-red/web-noise-suppressor';
import rnnoiseWorkletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import gtcrnWorkletUrl from '@sapphi-red/web-noise-suppressor/gtcrnWorklet.js?url';
import gateWorkletUrl from '@sapphi-red/web-noise-suppressor/noiseGateWorklet.js?url&no-inline';
import rnnoiseWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import rnnoiseSimdWasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import gtcrnWasmUrl from '@sapphi-red/web-noise-suppressor/gtcrn.wasm?url';

export type SuppressorKind = 'rnnoise' | 'gtcrn';

export interface ProcessorConfig {
  suppressor: SuppressorKind | null;
  gate: { thresholdDb: number } | null;
  /** The graph built but emits only silence while input is audible. */
  onSilentOutput?: () => void;
}

/** RNNoise assumes 48 kHz; GTCRN supports 16/48 kHz and reads the rate from
 *  the context, throwing *inside the worklet* (= silently) on anything else.
 *  So the context is forced to 48 kHz and verified. */
const SAMPLE_RATE = 48_000;

let rnnoiseBinary: Promise<ArrayBuffer> | null = null;
let gtcrnBinary: Promise<ArrayBuffer> | null = null;

function rnnoiseWasm(): Promise<ArrayBuffer> {
  rnnoiseBinary ??= loadRnnoise({ url: rnnoiseWasmUrl, simdUrl: rnnoiseSimdWasmUrl }).catch((e: unknown) => {
    rnnoiseBinary = null; // let a later attempt retry the fetch
    throw e;
  });
  return rnnoiseBinary;
}

function gtcrnWasm(): Promise<ArrayBuffer> {
  gtcrnBinary ??= loadGtcrn({ url: gtcrnWasmUrl }).catch((e: unknown) => {
    gtcrnBinary = null;
    throw e;
  });
  return gtcrnBinary;
}

/** Can this browser run the worklet pipeline at all? */
export function processingSupported(): boolean {
  return typeof AudioWorkletNode !== 'undefined' && typeof WebAssembly !== 'undefined';
}

/** Warm the WASM caches (e.g. when the call screen opens) so switching modes
 *  mid-call doesn't wait on a download. Failures are ignored here — `init`
 *  surfaces them. */
export function prefetchSuppressor(kind: SuppressorKind): void {
  void (kind === 'rnnoise' ? rnnoiseWasm() : gtcrnWasm()).catch(() => undefined);
}

export class DenAudioProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  readonly name = 'den-audio';
  processedTrack?: MediaStreamTrack;

  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private suppressor: RnnoiseWorkletNode | GtcrnWorkletNode | null = null;
  private gate: NoiseGateWorkletNode | null = null;
  private dest: MediaStreamAudioDestinationNode | null = null;
  private watchdog: number | null = null;

  constructor(private readonly config: ProcessorConfig) {}

  async init(opts: AudioProcessorOptions): Promise<void> {
    await this.buildOrClean(opts.track);
  }

  async restart(opts: AudioProcessorOptions): Promise<void> {
    await this.teardown();
    await this.buildOrClean(opts.track);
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
    await this.teardown();
  }

  /** Non-LiveKit use (the Settings mic test): process `track`, return the
   *  processed output. `destroy()` when done. */
  async process(track: MediaStreamTrack): Promise<MediaStreamTrack> {
    await this.buildOrClean(track);
    return this.processedTrack!;
  }

  private async build(track: MediaStreamTrack): Promise<void> {
    if (!processingSupported()) throw new Error('AudioWorklet unavailable');
    const { suppressor, gate } = this.config;

    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    this.ctx = ctx;
    if (suppressor && ctx.sampleRate !== SAMPLE_RATE) {
      throw new Error(`AudioContext refused 48 kHz (got ${ctx.sampleRate})`);
    }
    // A context created after the tap that started the call may begin
    // suspended (iOS especially). WebKit lets it run while capture is live.
    if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);

    const [wasm] = await Promise.all([
      suppressor === 'rnnoise' ? rnnoiseWasm() : suppressor === 'gtcrn' ? gtcrnWasm() : Promise.resolve(null),
      suppressor === 'rnnoise' ? ctx.audioWorklet.addModule(rnnoiseWorkletUrl) : null,
      suppressor === 'gtcrn' ? ctx.audioWorklet.addModule(gtcrnWorkletUrl) : null,
      gate ? ctx.audioWorklet.addModule(gateWorkletUrl) : null,
    ]);

    // Firefox throws here when the track's rate differs from the context's;
    // the caller's fallback (browser suppression) covers it.
    const source = ctx.createMediaStreamSource(new MediaStream([track]));
    this.source = source;
    let tail: AudioNode = source;

    if (suppressor && wasm) {
      const node =
        suppressor === 'rnnoise'
          ? new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: wasm })
          : new GtcrnWorkletNode(ctx, { maxChannels: 1, wasmBinary: wasm });
      this.suppressor = node;
      tail.connect(node);
      tail = node;
    }
    if (gate) {
      const node = new NoiseGateWorkletNode(ctx, {
        openThreshold: gate.thresholdDb,
        // Hysteresis: close 6 dB below open so a voice hovering at the
        // threshold doesn't chatter the gate open/shut.
        closeThreshold: gate.thresholdDb - 6,
        // Long enough to carry through the gaps between words.
        holdMs: 220,
        maxChannels: 1,
      });
      this.gate = node;
      tail.connect(node);
      tail = node;
    }

    const dest = ctx.createMediaStreamDestination();
    this.dest = dest;
    tail.connect(dest);
    const out = dest.stream.getAudioTracks()[0];
    if (!out) throw new Error('no processed track');
    this.processedTrack = out;

    if (suppressor) this.startWatchdog(ctx, source, tail);
  }

  /**
   * Compare input and output loudness for the first few seconds. A
   * suppressor that loaded but never processes outputs exact zeros; real
   * suppression never does while someone is talking. The gate is excluded
   * (it's *supposed* to output silence below threshold), so this watches the
   * suppressor's own output when a gate follows it.
   */
  private startWatchdog(ctx: AudioContext, input: AudioNode, output: AudioNode): void {
    const watchNode = this.suppressor ?? output;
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
      this.suppressor?.disconnect();
      this.gate?.disconnect();
    } catch {
      // Already disconnected.
    }
    this.suppressor?.destroy();
    this.processedTrack?.stop();
    this.processedTrack = undefined;
    this.source = this.suppressor = this.gate = this.dest = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== 'closed') await ctx.close().catch(() => undefined);
  }
}

/** A live input-level meter for a mic track (0..1, ~dBFS-mapped). Used by the
 *  mic test and the gate threshold slider. Returns a stop function. */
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
