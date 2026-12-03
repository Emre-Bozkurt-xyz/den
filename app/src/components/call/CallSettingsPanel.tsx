/**
 * Call audio/video settings (docs/CALLS.md §5) — the same panel in the
 * in-call sheet and in Settings → Calls. Changes apply live: the call
 * controller watches the settings store and republishes the mic.
 *
 * The mic test runs the REAL pipeline (same capture constraints, same
 * DenAudioProcessor) so what you hear in "Hear yourself" is what the call
 * sends — the honest way to compare Standard / High / Max on your own
 * keyboard.
 *
 * Main-bundle safe: imports `lib/call/noise` (types-only from livekit-client)
 * and the settings store, never the controller.
 */
import { useEffect, useRef, useState } from 'react';
import { Headphones, Mic, Square } from 'lucide-react';
import {
  NOISE_MODES,
  getCallSettings,
  keyLabel,
  updateCallSettings,
  useCallSettings,
  type NoiseMode,
} from '../../lib/call/settings';
import { DenAudioProcessor, meterTrack, processingSupported } from '../../lib/call/noise';

function useDevices(): MediaDeviceInfo[] {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  useEffect(() => {
    const md = navigator.mediaDevices as MediaDevices | undefined;
    if (!md?.enumerateDevices) return;
    const load = () => void md.enumerateDevices().then(setDevices).catch(() => undefined);
    load();
    md.addEventListener('devicechange', load);
    return () => md.removeEventListener('devicechange', load);
  }, []);
  return devices;
}

const supportsSinkId = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
const finePointer = typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches === true;

function suppressorOf(mode: NoiseMode) {
  return mode === 'high' ? ('rnnoise' as const) : mode === 'max' ? ('gtcrn' as const) : null;
}

function DeviceSelect({
  label,
  kind,
  devices,
  value,
  onChange,
}: {
  label: string;
  kind: MediaDeviceKind;
  devices: MediaDeviceInfo[];
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const list = devices.filter((d) => d.kind === kind && d.deviceId);
  if (list.length === 0) return null;
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="text-text-secondary">{label}</span>
      <select
        className="rounded-sm border border-border bg-surface px-2 py-2 text-text-primary"
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value || null)}
      >
        <option value="">System default</option>
        {list.map((d, i) => (
          <option key={d.deviceId} value={d.deviceId}>
            {d.label || `${label} ${i + 1}`}
          </option>
        ))}
      </select>
    </label>
  );
}

function Toggle({ checked, onChange, label, detail }: { checked: boolean; onChange: (v: boolean) => void; label: string; detail?: string }) {
  return (
    <label className="flex items-start justify-between gap-3 py-1 text-sm">
      <span className="min-w-0">
        <span className="block">{label}</span>
        {detail && <span className="block text-xs text-text-secondary">{detail}</span>}
      </span>
      <input type="checkbox" className="mt-0.5 h-5 w-5 shrink-0 accent-[var(--accent)]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

/** Level bar with the gate threshold marked on it. */
function LevelMeter({ level, thresholdDb, showThreshold }: { level: number; thresholdDb: number; showThreshold: boolean }) {
  const thresholdPos = Math.min(1, Math.max(0, (thresholdDb + 80) / 60));
  const open = level >= thresholdPos;
  return (
    <div className="relative h-2.5 w-full overflow-hidden rounded-pill bg-surface-sunken" aria-hidden>
      <div
        className={'absolute inset-y-0 left-0 rounded-pill ' + (showThreshold && !open ? 'bg-text-muted' : 'bg-emerald-500')}
        style={{ width: `${Math.round(level * 100)}%`, transition: 'width 60ms linear' }}
      />
      {showThreshold && <div className="absolute inset-y-0 w-0.5 bg-text-primary" style={{ left: `${thresholdPos * 100}%` }} />}
    </div>
  );
}

export function CallSettingsPanel({
  liveMicTrack,
  activeMode,
  notice,
  inCall,
}: {
  /** In a call: the live mic, metered instead of opening a test stream. */
  liveMicTrack?: MediaStreamTrack | null;
  /** What the call is actually running (after any fallback). */
  activeMode?: NoiseMode | null;
  notice?: string | null;
  inCall?: boolean;
}) {
  const s = useCallSettings();
  const devices = useDevices();
  const [level, setLevel] = useState(0);
  const [testing, setTesting] = useState(false);
  const [loopback, setLoopback] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [capturingKey, setCapturingKey] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);

  // In a call: meter the live mic.
  useEffect(() => {
    if (!liveMicTrack) return;
    return meterTrack(liveMicTrack, (l) => setLevel(l));
  }, [liveMicTrack]);

  // Mic test (outside a call): rebuild whenever anything that shapes the
  // signal changes, so the meter and loopback always reflect the settings.
  useEffect(() => {
    if (!testing || liveMicTrack) return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let proc: DenAudioProcessor | null = null;
    let stopMeter: (() => void) | null = null;
    const audioEl = audioRef.current;
    const cfg = getCallSettings();
    void (async () => {
      try {
        const ml = suppressorOf(cfg.noiseMode);
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: cfg.audioInputId ? { exact: cfg.audioInputId } : undefined,
            channelCount: 1,
            echoCancellation: cfg.noiseMode === 'off' ? cfg.echoCancellation : true,
            noiseSuppression: cfg.noiseMode === 'standard',
            autoGainControl: cfg.noiseMode !== 'off',
          },
        });
        if (cancelled) return;
        let out = stream.getAudioTracks()[0]!;
        const gate = cfg.gateEnabled ? { thresholdDb: cfg.gateThresholdDb } : null;
        if ((ml || gate) && processingSupported()) {
          proc = new DenAudioProcessor({ suppressor: ml, gate });
          try {
            out = await proc.process(out);
          } catch {
            setTestError("This device couldn't run the selected noise filter — calls would fall back to Standard.");
          }
        }
        if (cancelled) return;
        stopMeter = meterTrack(out, (l) => setLevel(l));
        if (audioEl) {
          audioEl.srcObject = loopback ? new MediaStream([out]) : null;
          if (loopback) void audioEl.play().catch(() => undefined);
        }
      } catch (err) {
        setTestError(err instanceof Error && err.name === 'NotAllowedError' ? 'Microphone access was blocked.' : 'Could not open the microphone.');
        setTesting(false);
      }
    })();
    return () => {
      cancelled = true;
      stopMeter?.();
      void proc?.destroy();
      stream?.getTracks().forEach((t) => t.stop());
      if (audioEl) audioEl.srcObject = null;
      setLevel(0);
    };
  }, [testing, loopback, liveMicTrack, s.noiseMode, s.echoCancellation, s.gateEnabled, s.gateThresholdDb, s.audioInputId]);

  // Push-to-talk key capture.
  useEffect(() => {
    if (!capturingKey) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code !== 'Escape') updateCallSettings({ pushToTalkKey: e.code });
      setCapturingKey(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [capturingKey]);

  const showMeter = !!liveMicTrack || testing;

  return (
    <div className="flex flex-col gap-5 text-text-primary">
      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-semibold">Noise suppression</h3>
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Noise suppression">
          {NOISE_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={s.noiseMode === m.id}
              onClick={() => updateCallSettings({ noiseMode: m.id })}
              className={
                'rounded-md border px-3 py-2 text-left text-sm ' +
                (s.noiseMode === m.id ? 'border-accent bg-accent/10' : 'border-border bg-surface')
              }
              style={{ touchAction: 'manipulation' }}
            >
              <span className="block font-medium">{m.label}</span>
              <span className="block text-xs leading-snug text-text-secondary">{m.detail}</span>
            </button>
          ))}
        </div>
        {inCall && activeMode && activeMode !== s.noiseMode && (
          <p className="text-xs text-amber-600 dark:text-amber-400">Running: {NOISE_MODES.find((m) => m.id === activeMode)?.label}</p>
        )}
        {notice && <p className="text-xs text-amber-600 dark:text-amber-400">{notice}</p>}
        {s.noiseMode === 'off' && (
          <Toggle
            checked={s.echoCancellation}
            onChange={(v) => updateCallSettings({ echoCancellation: v })}
            label="Echo cancellation"
            detail="Turn off only with headphones — otherwise others hear themselves."
          />
        )}
      </section>

      <section className="flex flex-col gap-2">
        <Toggle
          checked={s.gateEnabled}
          onChange={(v) => updateCallSettings({ gateEnabled: v })}
          label="Voice gate"
          detail="Stay silent until you speak above the line."
        />
        {s.gateEnabled && (
          <label className="flex flex-col gap-1 text-xs text-text-secondary">
            <span>Sensitivity ({s.gateThresholdDb} dB)</span>
            <input
              type="range"
              min={-80}
              max={-20}
              step={1}
              value={s.gateThresholdDb}
              onChange={(e) => updateCallSettings({ gateThresholdDb: Number(e.target.value) })}
              className="accent-[var(--accent)]"
            />
          </label>
        )}
        {showMeter && <LevelMeter level={level} thresholdDb={s.gateThresholdDb} showThreshold={s.gateEnabled} />}
        {!liveMicTrack && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setTestError(null);
                setTesting((t) => !t);
              }}
              className="flex items-center gap-1.5 rounded-pill bg-accent px-3 py-1.5 text-sm font-medium text-white"
              style={{ touchAction: 'manipulation' }}
            >
              {testing ? <Square size={14} /> : <Mic size={14} />}
              {testing ? 'Stop test' : 'Test microphone'}
            </button>
            {testing && (
              <button
                type="button"
                onClick={() => setLoopback((v) => !v)}
                aria-pressed={loopback}
                className={'flex items-center gap-1.5 rounded-pill border px-3 py-1.5 text-sm ' + (loopback ? 'border-accent text-accent' : 'border-border')}
                style={{ touchAction: 'manipulation' }}
              >
                <Headphones size={14} />
                Hear yourself
              </button>
            )}
            {testing && loopback && <span className="text-xs text-text-secondary">Use headphones.</span>}
          </div>
        )}
        {testError && <p className="text-xs text-red-600 dark:text-red-400">{testError}</p>}
        <audio ref={audioRef} hidden />
      </section>

      {finePointer && (
        <section className="flex flex-col gap-2">
          <Toggle
            checked={s.pushToTalk}
            onChange={(v) => updateCallSettings({ pushToTalk: v })}
            label="Push to talk"
            detail="Your mic only transmits while the key is held (Den must be the focused window)."
          />
          {s.pushToTalk && (
            <div className="flex items-center gap-2 text-sm">
              <span className="text-text-secondary">Key</span>
              <button
                type="button"
                onClick={() => setCapturingKey(true)}
                className="rounded-sm border border-border bg-surface px-3 py-1 font-mono"
              >
                {capturingKey ? 'Press a key…' : keyLabel(s.pushToTalkKey)}
              </button>
            </div>
          )}
        </section>
      )}

      <section className="flex flex-col gap-3">
        <h3 className="text-sm font-semibold">Devices</h3>
        <DeviceSelect label="Microphone" kind="audioinput" devices={devices} value={s.audioInputId} onChange={(id) => updateCallSettings({ audioInputId: id })} />
        <DeviceSelect label="Camera" kind="videoinput" devices={devices} value={s.videoInputId} onChange={(id) => updateCallSettings({ videoInputId: id })} />
        {supportsSinkId && (
          <DeviceSelect label="Speaker" kind="audiooutput" devices={devices} value={s.audioOutputId} onChange={(id) => updateCallSettings({ audioOutputId: id })} />
        )}
        {devices.length > 0 && devices.every((d) => !d.label) && (
          <p className="text-xs text-text-secondary">Device names appear after you allow microphone access (try the mic test).</p>
        )}
        <Toggle checked={s.mirrorSelf} onChange={(v) => updateCallSettings({ mirrorSelf: v })} label="Mirror my video" detail="Only how you see yourself." />
      </section>
    </div>
  );
}
