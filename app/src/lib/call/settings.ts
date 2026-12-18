/**
 * Call preferences (docs/CALLS.md §5) — per DEVICE, in localStorage.
 *
 * Deliberately not `users.settings`: device ids only mean something on the
 * device that reported them, and the right noise mode depends on that
 * device's CPU (a desktop runs DeepFilterNet3 comfortably; an older phone may
 * prefer RNNoise). This does not bend invariant 3 — nothing here is data anyone
 * else needs, and an evicted store just means defaults come back.
 */
import { useSyncExternalStore } from 'react';

/** off = "Original sound" (no processing — music); standard = the browser's
 *  own suppression; high = RNNoise (48 kHz); max = DeepFilterNet 3 (48 kHz). */
export type NoiseMode = 'off' | 'standard' | 'high' | 'max';

export interface CallSettings {
  noiseMode: NoiseMode;
  /** Only consulted in Original sound: echo cancellation stays on in every
   *  other mode (it must run before any ML stage). Off is for headphones. */
  echoCancellation: boolean;
  /** Automatic near-field voice isolation (in High / Max modes): tracks your
   *  close voice and suppresses distant voices like a roommate talking. */
  voiceIsolation: boolean;
  /** Manual voice gate: silence the mic below a fixed threshold (overrides auto isolation). */
  gateEnabled: boolean;
  /** dBFS, -80 (open for anything) … -20 (only loud speech). */
  gateThresholdDb: number;
  /** Desktop push-to-talk: the mic only transmits while the key is held. */
  pushToTalk: boolean;
  /** `KeyboardEvent.code`, e.g. 'Backquote', 'KeyV'. */
  pushToTalkKey: string;
  audioInputId: string | null;
  videoInputId: string | null;
  audioOutputId: string | null;
  /** Mirror your own camera tile (what you see, not what others see). */
  mirrorSelf: boolean;
}

const STORAGE_KEY = 'den.callSettings.v1';

export const NOISE_MODES: { id: NoiseMode; label: string; detail: string }[] = [
  { id: 'off', label: 'Original sound', detail: 'No processing. For music or a quiet room with headphones.' },
  { id: 'standard', label: 'Standard', detail: "Your browser's built-in suppression. Lightest on battery." },
  { id: 'high', label: 'High', detail: 'RNNoise (48 kHz). Removes fans, hum and typing. Light for phones.' },
  { id: 'max', label: 'Max', detail: 'DeepFilterNet 3 (48 kHz). Zoom-grade noise & chatter removal.' },
];

function coarsePointer(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
}

export function defaultCallSettings(): CallSettings {
  return {
    // Phones get RNNoise by default: DeepFilterNet3 is ~12 MB compressed and
    // heavier on mobile CPUs; desktops get fullband DeepFilterNet3.
    noiseMode: coarsePointer() ? 'high' : 'max',
    echoCancellation: true,
    voiceIsolation: true,
    gateEnabled: false,
    gateThresholdDb: -50,
    pushToTalk: false,
    pushToTalkKey: 'Backquote',
    audioInputId: null,
    videoInputId: null,
    audioOutputId: null,
    mirrorSelf: true,
  };
}

const MODES = new Set<NoiseMode>(['off', 'standard', 'high', 'max']);

/** Whitelist-merge over defaults, the same posture as `PATCH /me`: an old or
 *  corrupted stored blob can only ever fill known keys with right-typed values. */
export function parseCallSettings(raw: string | null): CallSettings {
  const base = defaultCallSettings();
  if (!raw) return base;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return base;
  }
  if (!v || typeof v !== 'object') return base;
  const str = (x: unknown) => (typeof x === 'string' && x.length > 0 && x.length < 512 ? x : null);
  return {
    noiseMode: MODES.has(v.noiseMode as NoiseMode) ? (v.noiseMode as NoiseMode) : base.noiseMode,
    echoCancellation: typeof v.echoCancellation === 'boolean' ? v.echoCancellation : base.echoCancellation,
    voiceIsolation: typeof v.voiceIsolation === 'boolean' ? v.voiceIsolation : base.voiceIsolation,
    gateEnabled: typeof v.gateEnabled === 'boolean' ? v.gateEnabled : base.gateEnabled,
    gateThresholdDb:
      typeof v.gateThresholdDb === 'number' && Number.isFinite(v.gateThresholdDb)
        ? Math.min(-20, Math.max(-80, Math.round(v.gateThresholdDb)))
        : base.gateThresholdDb,
    pushToTalk: typeof v.pushToTalk === 'boolean' ? v.pushToTalk : base.pushToTalk,
    pushToTalkKey: str(v.pushToTalkKey) ?? base.pushToTalkKey,
    audioInputId: str(v.audioInputId),
    videoInputId: str(v.videoInputId),
    audioOutputId: str(v.audioOutputId),
    mirrorSelf: typeof v.mirrorSelf === 'boolean' ? v.mirrorSelf : base.mirrorSelf,
  };
}

// ─── store ──────────────────────────────────────────────────────────────────

let current: CallSettings | null = null;
const listeners = new Set<() => void>();

function read(): CallSettings {
  if (current) return current;
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    // Storage blocked (private mode) — defaults for this session.
  }
  current = parseCallSettings(raw);
  return current;
}

export function getCallSettings(): CallSettings {
  return read();
}

export function updateCallSettings(patch: Partial<CallSettings>): CallSettings {
  current = { ...read(), ...patch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    // Not persisted; still applies for this session.
  }
  for (const l of listeners) l();
  return current;
}

export function subscribeCallSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCallSettings(): CallSettings {
  return useSyncExternalStore(subscribeCallSettings, read, read);
}

/** Human label for a `KeyboardEvent.code`. */
export function keyLabel(code: string): string {
  if (code === 'Backquote') return '`';
  if (code === 'Space') return 'Space';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return `Num ${code.slice(6)}`;
  return code.replace(/(Left|Right)$/, ' $1');
}
