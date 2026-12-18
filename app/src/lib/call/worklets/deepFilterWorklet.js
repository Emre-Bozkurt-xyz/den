/* global AudioWorkletProcessor, registerProcessor, sampleRate, TextDecoder, WebAssembly, performance */
/**
 * DeepFilterNet3 AudioWorkletProcessor (48 kHz fullband, WASM SIMD).
 *
 * Uses the self-hosted `df_bg.wasm` binary from `@lofcz/deepfilternet-web`
 * (DeepFilterNet3 weights baked in, zero CDN fetches — CLAUDE.md invariant 10).
 *
 * Compared to the package's bundled worklet, this wrapper adds:
 *  - Safari/WebKit TextDecoder and crypto.getRandomValues fallbacks
 *  - `df_set_post_filter_beta` support for stronger residual chatter removal
 *  - explicit `df_free()` cleanup on destroy (prevents ~15 MB WASM leaks)
 *  - `ready` / `error` handshake so the caller never publishes before init
 *  - zero-allocation frame output buffer reuse in the audio render loop
 *  - 24 ms linear fade-in after priming (no startup click)
 *  - CPU overrun detection so slow devices fall back cleanly instead of crackling
 */

const WORKLET_QUANTUM = 128;
const FADE_IN_SAMPLES = 1152; // 24 ms @ 48 kHz
const OVERLOAD_WINDOW_FRAMES = 100; // 1.0 s of 10 ms frames
const OVERLOAD_BUDGET_MS = 8.5; // >85% of a 10 ms frame budget = risk of crackle
const OVERLOAD_STRIKES = 3; // 3 consecutive overloaded seconds -> report
// DeepFilterNet3's compiled libDF has an internal silence/LSNR cliff around
// -39 dBFS. With browser pre-AGC turned off, relaxed speech on typical laptop
// mics sits around -38 to -46 dBFS. A unity-compensated +12 dB (4x) pre-gain
// shifts that cliff down to ~-51 dBFS so soft speech passes cleanly with ~0 dB
// loss while preserving the true level difference for downstream voice isolation.
const DEFAULT_PRE_GAIN = 4.0;
const MIN_PRE_GAIN = 1.0;

function fallbackDecodeUtf8(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const c = bytes[i++];
    if (c < 128) {
      out += String.fromCharCode(c);
    } else if (c < 224) {
      out += String.fromCharCode(((c & 31) << 6) | (bytes[i++] & 63));
    } else if (c < 240) {
      out += String.fromCharCode(((c & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
    } else {
      const cp = (((c & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63)) - 65536;
      out += String.fromCharCode(55296 + (cp >> 10), 56320 + (cp & 1023));
    }
  }
  return out;
}

const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }) : null;

function instantiateDf(wasmModule) {
  let wasm = null;
  let cachedF32 = null;
  let cachedU8 = null;
  let reusedOut = null;
  let expectedFrameLen = 0;

  const getF32 = () => {
    if (cachedF32 === null || cachedF32.byteLength === 0) {
      cachedF32 = new Float32Array(wasm.memory.buffer);
    }
    return cachedF32;
  };
  const getU8 = () => {
    if (cachedU8 === null || cachedU8.byteLength === 0) {
      cachedU8 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedU8;
  };
  const readString = (ptr, len) => {
    const slice = getU8().subarray(ptr >>> 0, (ptr >>> 0) + len);
    return textDecoder ? textDecoder.decode(slice) : fallbackDecodeUtf8(slice);
  };

  const imports = {
    './df_bg.js': {
      __wbg___wbindgen_throw_6b64449b9b9ed33c(ptr, len) {
        throw new Error(readString(ptr, len));
      },
      __wbg_getRandomValues_cc7f052a444bb2ce(ptr, len) {
        const dst = getU8().subarray(ptr >>> 0, (ptr >>> 0) + len);
        if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
          globalThis.crypto.getRandomValues(dst);
        } else {
          for (let i = 0; i < dst.length; i++) dst[i] = (Math.random() * 256) | 0;
        }
      },
      __wbg_new_from_slice_b6858b485924da4e(ptr, len) {
        const slice = getF32().subarray((ptr >>> 0) / 4, (ptr >>> 0) / 4 + len);
        if (reusedOut !== null && len === expectedFrameLen) {
          reusedOut.set(slice);
          return reusedOut;
        }
        return new Float32Array(slice);
      },
      __wbindgen_init_externref_table() {
        const table = wasm.__wbindgen_externrefs;
        const offset = table.grow(4);
        table.set(0, undefined);
        table.set(offset + 0, undefined);
        table.set(offset + 1, null);
        table.set(offset + 2, true);
        table.set(offset + 3, false);
      },
    },
  };

  const mod = wasmModule instanceof WebAssembly.Module ? wasmModule : new WebAssembly.Module(wasmModule);
  const instance = new WebAssembly.Instance(mod, imports);
  wasm = instance.exports;
  wasm.__wbindgen_start();

  return {
    createDefault(attenLim) {
      return wasm.df_create_default(attenLim) >>> 0;
    },
    getFrameLength(handle) {
      const len = wasm.df_get_frame_length(handle) >>> 0;
      expectedFrameLen = len;
      reusedOut = new Float32Array(len);
      return len;
    },
    setAttenLim(handle, db) {
      wasm.df_set_atten_lim(handle, db);
    },
    setPostFilterBeta(handle, beta) {
      wasm.df_set_post_filter_beta(handle, beta);
    },
    processFrame(handle, input) {
      const ptr = wasm.__wbindgen_malloc_command_export(input.length * 4, 4) >>> 0;
      getF32().set(input, ptr / 4);
      return wasm.df_process_frame(handle, ptr, input.length);
    },
    free(handle) {
      wasm.df_free(handle);
    },
  };
}

class DenDeepFilterProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.df = null;
    this.handle = 0;
    this.frameLength = 480;
    this.ringSize = 480 * 4;
    this.inRing = new Float32Array(0);
    this.outRing = new Float32Array(0);
    this.frameBuf = new Float32Array(0);
    this.inWrite = 0;
    this.inRead = 0;
    this.outWrite = 0;
    this.outRead = 0;
    this.ready = false;
    this.alive = true;
    this.bypass = false;
    this.primed = false;
    this.fadeSample = 0;
    this.preGain = DEFAULT_PRE_GAIN;

    this.perfFrames = 0;
    this.perfTotalMs = 0;
    this.overloadStrikes = 0;
    this.overloadReported = false;

    try {
      if (sampleRate !== 48000) {
        throw new Error(`DeepFilterNet3 requires 48000 Hz (got ${sampleRate})`);
      }
      const df = instantiateDf(opts.wasmModule);
      const attenLim = typeof opts.attenuationLimit === 'number' ? opts.attenuationLimit : 100;
      const handle = df.createDefault(attenLim);
      if (!handle) throw new Error('df_create_default returned null handle');
      const postFilterBeta = typeof opts.postFilterBeta === 'number' ? opts.postFilterBeta : 0.02;
      if (postFilterBeta > 0) df.setPostFilterBeta(handle, postFilterBeta);

      const frameLength = df.getFrameLength(handle);
      this.df = df;
      this.handle = handle;
      this.frameLength = frameLength;
      this.ringSize = frameLength * 4;
      this.inRing = new Float32Array(this.ringSize);
      this.outRing = new Float32Array(this.ringSize);
      this.frameBuf = new Float32Array(frameLength);
      this.ready = true;
      this.port.postMessage({ type: 'ready', frameLength });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.port.postMessage({ type: 'error', message });
    }

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'destroy') {
        this.cleanup();
      } else if (msg.type === 'setEnabled') {
        this.bypass = msg.value === false;
      } else if (msg.type === 'setAttenuationLimit' && typeof msg.value === 'number' && this.ready && this.handle) {
        this.df.setAttenLim(this.handle, msg.value);
      } else if (msg.type === 'setPostFilterBeta' && typeof msg.value === 'number' && this.ready && this.handle) {
        this.df.setPostFilterBeta(this.handle, msg.value);
      }
    };
  }

  cleanup() {
    this.alive = false;
    this.ready = false;
    if (this.df && this.handle) {
      try {
        this.df.free(this.handle);
      } catch {
        // Ignore teardown errors.
      }
      this.handle = 0;
    }
    this.df = null;
  }

  available(write, read) {
    return (write - read + this.ringSize) % this.ringSize;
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
    if (!this.ready) {
      output.fill(0);
      return true;
    }
    if (this.bypass) {
      output.set(input);
      return true;
    }

    const ring = this.ringSize;
    for (let i = 0; i < input.length; i++) {
      this.inRing[this.inWrite] = input[i];
      this.inWrite = (this.inWrite + 1) % ring;
    }

    const hasPerf = typeof performance !== 'undefined' && typeof performance.now === 'function';
    while (this.available(this.inWrite, this.inRead) >= this.frameLength) {
      let framePeak = 0;
      for (let i = 0; i < this.frameLength; i++) {
        const s = this.inRing[this.inRead];
        this.frameBuf[i] = s;
        const a = s < 0 ? -s : s;
        if (a > framePeak) framePeak = a;
        this.inRead = (this.inRead + 1) % ring;
      }

      // Safety trim: if a hot studio mic would exceed 0.95 after preGain,
      // duck preGain so DeepFilterNet3 never clips, then smoothly recover (~300 ms).
      const needed = framePeak > 1e-4 ? 0.95 / framePeak : DEFAULT_PRE_GAIN;
      if (needed < this.preGain) {
        this.preGain = Math.max(MIN_PRE_GAIN, needed);
      } else if (this.preGain < DEFAULT_PRE_GAIN) {
        this.preGain += 0.05 * (DEFAULT_PRE_GAIN - this.preGain);
      }
      const gain = this.preGain;
      const invGain = 1 / gain;
      for (let i = 0; i < this.frameLength; i++) {
        this.frameBuf[i] *= gain;
      }

      const t0 = hasPerf ? performance.now() : 0;
      const processed = this.df.processFrame(this.handle, this.frameBuf);
      if (hasPerf && !this.overloadReported) {
        this.perfTotalMs += performance.now() - t0;
        this.perfFrames++;
        if (this.perfFrames >= OVERLOAD_WINDOW_FRAMES) {
          const avgMs = this.perfTotalMs / this.perfFrames;
          this.perfTotalMs = 0;
          this.perfFrames = 0;
          if (avgMs > OVERLOAD_BUDGET_MS) {
            this.overloadStrikes++;
            if (this.overloadStrikes >= OVERLOAD_STRIKES) {
              this.overloadReported = true;
              this.port.postMessage({ type: 'overloaded', avgMs });
            }
          } else {
            this.overloadStrikes = 0;
          }
        }
      }

      for (let i = 0; i < processed.length; i++) {
        this.outRing[this.outWrite] = processed[i] * invGain;
        this.outWrite = (this.outWrite + 1) % ring;
      }
      if (!this.primed) this.primed = true;
    }

    const quantum = output.length || WORKLET_QUANTUM;
    if (this.primed && this.available(this.outWrite, this.outRead) >= quantum) {
      for (let i = 0; i < quantum; i++) {
        let sample = this.outRing[this.outRead];
        this.outRead = (this.outRead + 1) % ring;
        if (this.fadeSample < FADE_IN_SAMPLES) {
          sample *= this.fadeSample / FADE_IN_SAMPLES;
          this.fadeSample++;
        }
        output[i] = sample;
      }
    } else {
      output.fill(0);
    }
    return true;
  }
}

registerProcessor('den-deepfilter-processor', DenDeepFilterProcessor);
