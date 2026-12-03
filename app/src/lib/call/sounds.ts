/**
 * Call sounds, synthesized with WebAudio — no audio assets, nothing fetched.
 *
 * ⚠️ Autoplay: an AudioContext can only start inside a user gesture on iOS
 * and (without prior interaction) on Chrome. `installAudioUnlock` resumes the
 * shared context on the first tap/keypress anywhere in the app, so an
 * incoming call later can actually ring. A device that has had no
 * interaction since launch (cold start from a notification tap counts as
 * one) rings silently — the visual ring + vibration still show.
 */

let shared: AudioContext | null = null;

function ctx(): AudioContext | null {
  if (typeof AudioContext === 'undefined') return null;
  shared ??= new AudioContext();
  return shared;
}

/** Resume the shared context on the first gesture. Returns an uninstaller. */
export function installAudioUnlock(): () => void {
  const unlock = () => {
    const c = ctx();
    if (c && c.state === 'suspended') void c.resume().catch(() => undefined);
    if (c?.state === 'running') remove();
  };
  const remove = () => {
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
  };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
  return remove;
}

/** One enveloped tone (or chord) starting at `at` seconds on the context clock. */
function tone(c: AudioContext, freqs: number[], at: number, dur: number, gain: number): void {
  const g = c.createGain();
  g.gain.setValueAtTime(0, at);
  g.gain.linearRampToValueAtTime(gain, at + 0.02);
  g.gain.setValueAtTime(gain, at + dur - 0.05);
  g.gain.linearRampToValueAtTime(0, at + dur);
  g.connect(c.destination);
  for (const f of freqs) {
    const o = c.createOscillator();
    o.type = 'sine';
    o.frequency.value = f;
    o.connect(g);
    o.start(at);
    o.stop(at + dur + 0.02);
  }
}

/** Chrome refuses (and logs an error for) vibrate before any user gesture. */
function canVibrate(): boolean {
  const ua = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
  return 'vibrate' in navigator && (ua ? ua.hasBeenActive : true);
}

function loop(periodMs: number, play: (c: AudioContext, t: number) => void, vibrate?: number[]): () => void {
  let stopped = false;
  const fire = () => {
    if (stopped) return;
    const c = ctx();
    if (c && c.state === 'running') play(c, c.currentTime + 0.01);
    if (vibrate && canVibrate()) navigator.vibrate(vibrate);
  };
  fire();
  const id = window.setInterval(fire, periodMs);
  return () => {
    stopped = true;
    window.clearInterval(id);
    if (vibrate && canVibrate()) navigator.vibrate(0);
  };
}

/** Incoming call: a rising three-note figure twice, every 3s, + vibration. */
export function startRingtone(): () => void {
  return loop(
    3000,
    (c, t) => {
      for (const offset of [0, 0.75]) {
        tone(c, [659.25], t + offset, 0.16, 0.18);
        tone(c, [783.99], t + offset + 0.18, 0.16, 0.18);
        tone(c, [987.77], t + offset + 0.36, 0.28, 0.18);
      }
    },
    [450, 200, 450],
  );
}

/** Outgoing, while nobody has answered: a soft classic ringback. */
export function startRingback(): () => void {
  return loop(4000, (c, t) => tone(c, [440, 480], t, 1.2, 0.05));
}

export function playJoinTone(): void {
  const c = ctx();
  if (!c || c.state !== 'running') return;
  const t = c.currentTime + 0.01;
  tone(c, [523.25], t, 0.12, 0.08);
  tone(c, [783.99], t + 0.12, 0.16, 0.08);
}

export function playLeaveTone(): void {
  const c = ctx();
  if (!c || c.state !== 'running') return;
  const t = c.currentTime + 0.01;
  tone(c, [783.99], t, 0.12, 0.08);
  tone(c, [523.25], t + 0.12, 0.16, 0.08);
}
