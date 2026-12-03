/**
 * The live call session (docs/CALLS.md §6) — one per app, outside React.
 *
 * Owns the LiveKit `Room`, the processed mic track, devices, push-to-talk,
 * the wake lock and remote audio playback. React reads it through
 * `useCallSnapshot()` (a `useSyncExternalStore` over `subscribe`/`getSnapshot`),
 * so a call survives any re-render, navigation, or the mobile/desktop tree
 * swap in App.tsx.
 *
 * Server truth rules (invariant 3): the call's STATE (`CallInfo`) only ever
 * comes from the server — the join response, then `call.state.updated`
 * frames. The session ends when the server says the call ended, when LiveKit
 * drops us (the server deletes the room on end, so that is the same signal
 * arriving by a second path), or when the user hangs up.
 */
import { useSyncExternalStore } from 'react';
import {
  AudioPresets,
  ConnectionState,
  DisconnectReason,
  LocalAudioTrack,
  LocalVideoTrack,
  Room,
  RoomEvent,
  ScreenSharePresets,
  Track,
  VideoPresets,
  createLocalAudioTrack,
  type AudioCaptureOptions,
  type RemoteTrack,
} from 'livekit-client';
import type { CallInfo } from '@den/shared';
import { declineCall, joinCall, leaveCall } from '../calls';
import { ApiFetchError } from '../api';
import { getCallSettings, subscribeCallSettings, type CallSettings } from './settings';
import { DenAudioProcessor, prefetchSuppressor, processingSupported, type SuppressorKind } from './noise';
import { playJoinTone, playLeaveTone } from './sounds';

export type CallPhase = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export interface CallSnapshot {
  phase: CallPhase;
  /** The chat being called — known from the tap, before the server answers. */
  chatId: string | null;
  call: CallInfo | null;
  room: Room | null;
  minimized: boolean;
  micEnabled: boolean;
  cameraEnabled: boolean;
  screenSharing: boolean;
  /** Remote audio is blocked by autoplay policy until a tap calls `startAudio`. */
  audioBlocked: boolean;
  /** What the mic pipeline actually runs (may differ from the setting after a fallback). */
  activeNoiseMode: CallSettings['noiseMode'] | null;
  /** Set when processing had to fall back — shown once in the settings sheet. */
  noiseNotice: string | null;
  /** Push-to-talk key currently held. */
  talking: boolean;
  error: string | null;
  /** Bumped on every Room event that can change what's rendered. */
  version: number;
}

const INITIAL: CallSnapshot = {
  phase: 'idle',
  chatId: null,
  call: null,
  room: null,
  minimized: false,
  micEnabled: true,
  cameraEnabled: false,
  screenSharing: false,
  audioBlocked: false,
  activeNoiseMode: null,
  noiseNotice: null,
  talking: false,
  error: null,
  version: 0,
};

/** Hooks the provider wires in (cache writes need the QueryClient). */
export interface ControllerHooks {
  onCallInfo: (call: CallInfo) => void;
}

function suppressorFor(mode: CallSettings['noiseMode']): SuppressorKind | null {
  if (mode === 'high') return 'rnnoise';
  if (mode === 'max') return 'gtcrn';
  return null;
}

function captureOptions(s: CallSettings, forceBrowserNs = false): AudioCaptureOptions {
  const ml = suppressorFor(s.noiseMode) !== null && !forceBrowserNs;
  const original = s.noiseMode === 'off' && !forceBrowserNs;
  return {
    deviceId: s.audioInputId ?? undefined,
    channelCount: 1,
    // Echo cancellation runs in every mode except Original sound with the
    // headphones toggle — and it must, since it can only run here, first.
    echoCancellation: original ? s.echoCancellation : true,
    // The ML stage wants the raw (echo-cancelled) signal; stacking the
    // browser's suppressor in front of it costs voice quality for nothing.
    noiseSuppression: !ml && !original,
    autoGainControl: !original,
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof ApiFetchError) return err.message;
  if (err instanceof DOMException && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
    return 'Microphone access was blocked. Allow it in your browser settings to join calls.';
  }
  if (err instanceof DOMException && err.name === 'NotFoundError') return 'No microphone was found on this device.';
  return err instanceof Error ? err.message : 'Something went wrong with the call.';
}

class CallController {
  private snap: CallSnapshot = INITIAL;
  private readonly listeners = new Set<() => void>();
  private hooks: ControllerHooks | null = null;
  private audioSink: HTMLDivElement | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private facing: 'user' | 'environment' = 'user';
  private settings: CallSettings = getCallSettings();
  private unsubSettings: (() => void) | null = null;
  private republishTimer: number | null = null;
  private joinSeq = 0;

  // ── store ────────────────────────────────────────────────────────────────
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
  getSnapshot = (): CallSnapshot => this.snap;
  private set(patch: Partial<CallSnapshot>): void {
    this.snap = { ...this.snap, ...patch, version: this.snap.version + 1 };
    for (const l of this.listeners) l();
  }
  private bump(): void {
    this.set({});
  }

  configure(hooks: ControllerHooks): void {
    this.hooks = hooks;
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  /** Start or join the call in `chatId`. Call from inside the tap handler. */
  async join(chatId: string, video: boolean): Promise<void> {
    if (this.snap.room && this.snap.call?.chatId === chatId) {
      this.set({ minimized: false });
      return;
    }
    if (this.snap.room) await this.hangup();
    const seq = ++this.joinSeq;
    this.settings = getCallSettings();
    const suppressor = suppressorFor(this.settings.noiseMode);
    if (suppressor) prefetchSuppressor(suppressor);
    this.set({ ...INITIAL, phase: 'connecting', chatId, minimized: false, cameraEnabled: video, version: this.snap.version + 1 });

    let room: Room | null = null;
    try {
      const res = await joinCall(chatId, video);
      if (seq !== this.joinSeq) return; // hung up while the request was in flight
      this.hooks?.onCallInfo(res.call);
      room = this.createRoom();
      this.set({ call: res.call, room });
      await room.connect(res.url, res.token, { autoSubscribe: true });
      if (seq !== this.joinSeq) {
        await room.disconnect();
        return;
      }
      await this.publishMic();
      if (video) await this.setCamera(true);
      this.set({ phase: 'connected', audioBlocked: !room.canPlaybackAudio });
      this.startSessionExtras();
    } catch (err) {
      if (seq !== this.joinSeq) return;
      const call = this.snap.call;
      await room?.disconnect().catch(() => undefined);
      // We may already be the call's only member server-side; don't leave a
      // ring going for a call we never managed to connect to.
      if (call) void leaveCall(call.id).catch(() => undefined);
      this.teardown();
      this.set({ error: errorMessage(err) });
    }
  }

  async hangup(): Promise<void> {
    this.joinSeq++;
    const { call, room } = this.snap;
    this.teardown();
    if (call) {
      leaveCall(call.id)
        .then((r) => this.hooks?.onCallInfo(r.call))
        .catch(() => undefined); // the webhook/reconciler gets there anyway
    }
    await room?.disconnect().catch(() => undefined);
  }

  async decline(call: CallInfo): Promise<void> {
    const r = await declineCall(call.id).catch(() => null);
    if (r) this.hooks?.onCallInfo(r.call);
  }

  /** A `call.state.updated` (or join/leave response) for any call. */
  applyServerCall(call: CallInfo): void {
    if (call.id !== this.snap.call?.id) return;
    if (call.status === 'ended') {
      // Ended while still unanswered with us in it: we're the caller (anyone
      // else joining would have answered it). Say why instead of just closing.
      const why = call.answeredAt ? null : call.endReason === 'declined' ? 'Call declined.' : 'No answer.';
      void this.endLocally(why);
      return;
    }
    this.set({ call });
  }

  clearError(): void {
    this.set({ error: null });
  }

  setMinimized(minimized: boolean): void {
    this.set({ minimized });
  }

  private async endLocally(error: string | null): Promise<void> {
    const room = this.snap.room;
    this.joinSeq++;
    this.teardown();
    if (error) this.set({ error });
    playLeaveTone();
    await room?.disconnect().catch(() => undefined);
  }

  private teardown(): void {
    this.stopSessionExtras();
    if (this.republishTimer !== null) window.clearTimeout(this.republishTimer);
    this.republishTimer = null;
    this.audioSink?.remove();
    void this.fallbackCtx?.close().catch(() => undefined);
    this.fallbackCtx = null;
    this.audioSink = null;
    this.snap.room?.removeAllListeners();
    this.set({ ...INITIAL, version: this.snap.version + 1 });
  }

  // ── room ──────────────────────────────────────────────────────────────────

  private createRoom(): Room {
    const s = this.settings;
    const room = new Room({
      adaptiveStream: true,
      dynacast: true,
      disconnectOnPageLeave: true,
      videoCaptureDefaults: { resolution: VideoPresets.h720.resolution, facingMode: 'user' },
      publishDefaults: {
        simulcast: true,
        videoCodec: 'vp8',
        videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
        screenShareEncoding: ScreenSharePresets.h1080fps15.encoding,
        red: true,
        dtx: true,
      },
      audioOutput: s.audioOutputId ? { deviceId: s.audioOutputId } : undefined,
    });

    const sink = document.createElement('div');
    sink.hidden = true;
    sink.dataset.denCallAudio = '';
    document.body.appendChild(sink);
    this.audioSink = sink;

    room
      .on(RoomEvent.TrackSubscribed, (track: RemoteTrack) => {
        if (track.kind === Track.Kind.Audio) sink.appendChild(track.attach());
        this.bump();
      })
      .on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
        track.detach().forEach((el) => el.remove());
        this.bump();
      })
      .on(RoomEvent.ParticipantConnected, () => {
        playJoinTone();
        this.bump();
      })
      .on(RoomEvent.ParticipantDisconnected, () => {
        playLeaveTone();
        this.bump();
      })
      .on(RoomEvent.TrackMuted, () => this.bump())
      .on(RoomEvent.TrackUnmuted, () => this.bump())
      .on(RoomEvent.ActiveSpeakersChanged, () => this.bump())
      .on(RoomEvent.ConnectionQualityChanged, () => this.bump())
      .on(RoomEvent.LocalTrackPublished, () => this.syncLocalFlags())
      .on(RoomEvent.LocalTrackUnpublished, () => this.syncLocalFlags())
      .on(RoomEvent.TrackStreamStateChanged, () => this.bump())
      .on(RoomEvent.AudioPlaybackStatusChanged, () => this.set({ audioBlocked: !room.canPlaybackAudio }))
      .on(RoomEvent.Reconnecting, () => this.set({ phase: 'reconnecting' }))
      .on(RoomEvent.SignalReconnecting, () => this.set({ phase: 'reconnecting' }))
      .on(RoomEvent.Reconnected, () => this.set({ phase: 'connected' }))
      .on(RoomEvent.MediaDevicesError, (e: Error) => this.set({ error: errorMessage(e) }))
      .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        if (this.snap.room !== room) return;
        if (reason === DisconnectReason.CLIENT_INITIATED) return;
        const msg =
          reason === DisconnectReason.DUPLICATE_IDENTITY
            ? 'You joined this call from another device.'
            : reason === DisconnectReason.PARTICIPANT_REMOVED
              ? 'You were removed from the call.'
              : reason === DisconnectReason.ROOM_DELETED
                ? null // the call ended — the normal way out
                : 'The call connection was lost.';
        void this.endLocally(msg);
      });
    return room;
  }

  private syncLocalFlags(): void {
    const lp = this.snap.room?.localParticipant;
    if (!lp) return;
    this.set({ cameraEnabled: lp.isCameraEnabled, screenSharing: lp.isScreenShareEnabled });
  }

  // ── microphone ────────────────────────────────────────────────────────────

  private micTrack(): LocalAudioTrack | null {
    const pub = this.snap.room?.localParticipant.getTrackPublication(Track.Source.Microphone);
    return pub?.track instanceof LocalAudioTrack ? pub.track : null;
  }

  /**
   * (Re)publish the mic with the current settings. Used on join and whenever
   * the noise mode, gate, echo setting or input device changes mid-call —
   * capture constraints can't be changed in place, so the track is replaced.
   */
  private async publishMic(): Promise<void> {
    const room = this.snap.room;
    if (!room) return;
    const s = this.settings;
    const lp = room.localParticipant;
    const old = this.micTrack();
    if (old) await lp.unpublishTrack(old, true);

    const suppressor = suppressorFor(s.noiseMode);
    const gate = s.gateEnabled ? { thresholdDb: s.gateThresholdDb } : null;
    const wantsProcessing = (suppressor !== null || gate !== null) && processingSupported();
    // No worklet support at all: capture with the browser's own suppressor
    // from the start rather than publishing a mic that ignores the setting.
    const browserOnly = suppressor !== null && !processingSupported();
    let active: CallSettings['noiseMode'] = browserOnly ? 'standard' : s.noiseMode;
    let notice: string | null = browserOnly ? "This browser can't run the noise filter, so the call uses Standard." : null;
    const publishOpts = {
      source: Track.Source.Microphone,
      dtx: s.noiseMode !== 'off',
      red: true,
      audioPreset: s.noiseMode === 'off' ? AudioPresets.musicHighQuality : AudioPresets.speech,
    };
    // Mute state survives a republish; push-to-talk starts closed. Muted
    // BEFORE publishing so not a frame of open mic goes out.
    const startMuted = !this.snap.micEnabled || (s.pushToTalk && !this.snap.talking);

    let track = await createLocalAudioTrack(captureOptions(s, browserOnly));
    if (startMuted) await track.mute();
    // Publish FIRST: LiveKit hands a track its AudioContext at publish time,
    // and `setProcessor` refuses a track without one.
    await lp.publishTrack(track, publishOpts);

    if (wantsProcessing) {
      try {
        await this.attachProcessor(track, suppressor, gate);
      } catch (err) {
        console.warn('call: noise processor failed, falling back to browser suppression', err);
        await lp.unpublishTrack(track, true);
        track = await createLocalAudioTrack(captureOptions(s, true));
        if (startMuted) await track.mute();
        await lp.publishTrack(track, publishOpts);
        active = 'standard';
        notice = "This device couldn't run the selected noise filter, so the call uses Standard.";
      }
    }
    this.set({ activeNoiseMode: active, noiseNotice: notice ?? this.snap.noiseNotice });
  }

  /** A controller-owned context, only to satisfy LiveKit's "track must have
   *  an AudioContext" precondition when the room hasn't provided one. The
   *  processor builds its own 48 kHz graph regardless. */
  private fallbackCtx: AudioContext | null = null;

  private async attachProcessor(track: LocalAudioTrack, suppressor: SuppressorKind | null, gate: { thresholdDb: number } | null): Promise<void> {
    const make = () =>
      new DenAudioProcessor({
        suppressor,
        gate,
        onSilentOutput: () => void this.fallbackToBrowserNs('The noise filter stopped producing audio on this device, so the call switched to Standard.'),
      });
    try {
      await track.setProcessor(make());
    } catch (err) {
      if (!(err instanceof Error) || !/audio context/i.test(err.message)) throw err;
      this.fallbackCtx ??= new AudioContext();
      await track.setAudioContext(this.fallbackCtx);
      await track.setProcessor(make());
    }
  }

  private async fallbackToBrowserNs(notice: string): Promise<void> {
    const room = this.snap.room;
    if (!room) return;
    const old = this.micTrack();
    if (old) await room.localParticipant.unpublishTrack(old, true);
    const track = await createLocalAudioTrack(captureOptions(this.settings, true));
    await room.localParticipant.publishTrack(track, { source: Track.Source.Microphone, dtx: true, red: true, audioPreset: AudioPresets.speech });
    if (!this.snap.micEnabled) await track.mute();
    this.set({ activeNoiseMode: 'standard', noiseNotice: notice });
  }

  async setMic(enabled: boolean): Promise<void> {
    this.set({ micEnabled: enabled });
    const t = this.micTrack();
    if (!t) return;
    if (enabled && !(this.settings.pushToTalk && !this.snap.talking)) await t.unmute();
    else await t.mute();
    this.bump();
  }

  // ── camera / screen ───────────────────────────────────────────────────────

  async setCamera(enabled: boolean): Promise<void> {
    const lp = this.snap.room?.localParticipant;
    if (!lp) return;
    try {
      await lp.setCameraEnabled(enabled, {
        deviceId: this.settings.videoInputId ?? undefined,
        facingMode: this.facing,
        resolution: VideoPresets.h720.resolution,
      });
    } catch (err) {
      this.set({ error: errorMessage(err).replace('Microphone', 'Camera').replace('microphone', 'camera') });
    }
    this.syncLocalFlags();
  }

  /** Mobile: swap front/back camera in place. */
  async flipCamera(): Promise<void> {
    const pub = this.snap.room?.localParticipant.getTrackPublication(Track.Source.Camera);
    const track = pub?.track;
    if (!(track instanceof LocalVideoTrack)) return;
    this.facing = this.facing === 'user' ? 'environment' : 'user';
    await track.restartTrack({ facingMode: this.facing }).catch(() => undefined);
    this.bump();
  }

  get facingMode(): 'user' | 'environment' {
    return this.facing;
  }

  async setScreenShare(enabled: boolean): Promise<void> {
    const lp = this.snap.room?.localParticipant;
    if (!lp) return;
    try {
      await lp.setScreenShareEnabled(enabled, {
        audio: true,
        contentHint: 'detail',
        resolution: ScreenSharePresets.h1080fps15.resolution,
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
        systemAudio: 'include',
      });
    } catch (err) {
      // Cancelling the picker rejects with NotAllowedError — not an error.
      if (!(err instanceof DOMException && err.name === 'NotAllowedError')) this.set({ error: errorMessage(err) });
    }
    this.syncLocalFlags();
  }

  async startAudio(): Promise<void> {
    await this.snap.room?.startAudio().catch(() => undefined);
    this.set({ audioBlocked: !(this.snap.room?.canPlaybackAudio ?? true) });
  }

  // ── settings reactions, push-to-talk, wake lock, media session ───────────

  private startSessionExtras(): void {
    this.unsubSettings = subscribeCallSettings(() => this.onSettingsChanged());
    window.addEventListener('keydown', this.onKeyDown, true);
    window.addEventListener('keyup', this.onKeyUp, true);
    window.addEventListener('blur', this.onBlur);
    document.addEventListener('visibilitychange', this.onVisibility);
    void this.acquireWakeLock();
    this.installMediaSession();
  }

  private stopSessionExtras(): void {
    this.unsubSettings?.();
    this.unsubSettings = null;
    window.removeEventListener('keydown', this.onKeyDown, true);
    window.removeEventListener('keyup', this.onKeyUp, true);
    window.removeEventListener('blur', this.onBlur);
    document.removeEventListener('visibilitychange', this.onVisibility);
    void this.wakeLock?.release().catch(() => undefined);
    this.wakeLock = null;
    this.clearMediaSession();
  }

  private onSettingsChanged(): void {
    const prev = this.settings;
    const next = getCallSettings();
    this.settings = next;
    const room = this.snap.room;
    if (!room || room.state !== ConnectionState.Connected) return;

    const micChanged =
      prev.noiseMode !== next.noiseMode ||
      prev.echoCancellation !== next.echoCancellation ||
      prev.gateEnabled !== next.gateEnabled ||
      prev.gateThresholdDb !== next.gateThresholdDb ||
      prev.audioInputId !== next.audioInputId;
    if (micChanged) {
      // Debounced: dragging the gate slider must not republish 60 times.
      if (this.republishTimer !== null) window.clearTimeout(this.republishTimer);
      this.republishTimer = window.setTimeout(() => {
        this.republishTimer = null;
        void this.publishMic().catch((err: unknown) => this.set({ error: errorMessage(err) }));
      }, 350);
    }
    if (prev.pushToTalk !== next.pushToTalk) void this.setMic(this.snap.micEnabled);
    if (prev.videoInputId !== next.videoInputId && next.videoInputId) {
      void room.switchActiveDevice('videoinput', next.videoInputId).catch(() => undefined);
    }
    if (prev.audioOutputId !== next.audioOutputId && next.audioOutputId) {
      void room.switchActiveDevice('audiooutput', next.audioOutputId).catch(() => undefined);
    }
  }

  private isTypingTarget(t: EventTarget | null): boolean {
    const el = t as HTMLElement | null;
    if (!el) return false;
    return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
  }

  private onKeyDown = (e: KeyboardEvent): void => {
    if (!this.settings.pushToTalk || e.code !== this.settings.pushToTalkKey || e.repeat) return;
    if (this.isTypingTarget(e.target)) return;
    e.preventDefault();
    this.set({ talking: true });
    if (this.snap.micEnabled) void this.micTrack()?.unmute();
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    if (!this.settings.pushToTalk || e.code !== this.settings.pushToTalkKey) return;
    this.set({ talking: false });
    void this.micTrack()?.mute();
  };

  /** Losing focus drops the key without a keyup — close the mic. */
  private onBlur = (): void => {
    if (!this.settings.pushToTalk || !this.snap.talking) return;
    this.set({ talking: false });
    void this.micTrack()?.mute();
  };

  private onVisibility = (): void => {
    if (document.visibilityState === 'visible') void this.acquireWakeLock();
  };

  /** Keep the screen awake during a call. Released by the browser whenever
   *  the page is hidden, so it's re-acquired on every return. */
  private async acquireWakeLock(): Promise<void> {
    if (!('wakeLock' in navigator) || this.wakeLock || document.visibilityState !== 'visible') return;
    try {
      const lock = await navigator.wakeLock.request('screen');
      this.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (this.wakeLock === lock) this.wakeLock = null;
      });
    } catch {
      // Not allowed right now (battery saver, iOS < 16.4) — cosmetic.
    }
  }

  private installMediaSession(): void {
    const ms = navigator.mediaSession as MediaSession | undefined;
    if (!ms) return;
    const set = (action: string, handler: (() => void) | null) => {
      try {
        ms.setActionHandler(action as MediaSessionAction, handler);
      } catch {
        // Action unsupported in this browser.
      }
    };
    set('togglemicrophone', () => void this.setMic(!this.snap.micEnabled));
    set('togglecamera', () => void this.setCamera(!this.snap.cameraEnabled));
    set('hangup', () => void this.hangup());
  }

  private clearMediaSession(): void {
    const ms = navigator.mediaSession as MediaSession | undefined;
    if (!ms) return;
    for (const a of ['togglemicrophone', 'togglecamera', 'hangup']) {
      try {
        ms.setActionHandler(a as MediaSessionAction, null);
      } catch {
        // ignore
      }
    }
  }
}

export const callController = new CallController();

export function useCallSnapshot(): CallSnapshot {
  return useSyncExternalStore(callController.subscribe, callController.getSnapshot, callController.getSnapshot);
}
