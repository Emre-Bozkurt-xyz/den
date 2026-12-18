/**
 * Full-screen call view (docs/CALLS.md §6).
 *
 * Stage layouts:
 *  - someone sharing a screen → the share fills the stage, cameras in a strip;
 *  - exactly two people (any 1:1) → the other person full-bleed, you in a
 *    corner tile (tap to swap);
 *  - otherwise → an auto grid.
 * The layout depends on how many people are in the room, never on whether
 * the chat is a DM (PROJECT.md §15).
 */
import { useEffect, useState } from 'react';
import {
  ChevronDown,
  Mic,
  MicOff,
  MonitorOff,
  MonitorUp,
  PhoneOff,
  Settings2,
  SwitchCamera,
  Video,
  VideoOff,
  Volume2,
  X,
} from 'lucide-react';
import { formatCallDuration, type ChatSummary, type MeResponse } from '@den/shared';
import { LocalAudioTrack, Track, type Participant } from 'livekit-client';
import { callController, type CallSnapshot } from '../../lib/call/controller';
import { keyLabel, useCallSettings } from '../../lib/call/settings';
import { useBackHandler } from '../../lib/backStack';
import { ParticipantTile, tilesFor, type TileModel } from './ParticipantTile';
import { CallSettingsPanel } from './CallSettingsPanel';

export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** "Ringing…", "Connecting…", "Reconnecting…" or the elapsed time. */
export function callStatusLine(snap: CallSnapshot, meId: string, now: number): string {
  if (snap.phase === 'connecting') return 'Connecting…';
  if (snap.phase === 'reconnecting') return 'Reconnecting…';
  const call = snap.call;
  if (!call) return '';
  if (call.answeredAt) return formatCallDuration((now - Date.parse(call.answeredAt)) / 1000);
  return call.startedBy === meId ? 'Ringing…' : 'Waiting for others…';
}

const canScreenShare =
  typeof navigator !== 'undefined' &&
  !!navigator.mediaDevices &&
  'getDisplayMedia' in navigator.mediaDevices &&
  window.matchMedia?.('(pointer: fine)').matches === true;
const isTouch = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;

function ControlButton({
  onClick,
  label,
  active = true,
  danger = false,
  children,
  wide = false,
}: {
  onClick: () => void;
  label: string;
  /** false = the "off" look (muted mic, camera off). */
  active?: boolean;
  danger?: boolean;
  wide?: boolean;
  children: React.ReactNode;
}) {
  const look = danger
    ? 'bg-red-600 text-white hover:bg-red-500'
    : active
      ? 'bg-white/15 text-white hover:bg-white/25'
      : 'bg-white text-neutral-900 hover:bg-neutral-200';
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      className={`grid h-14 place-items-center rounded-pill transition-colors ${wide ? 'w-20' : 'w-14'} ${look}`}
      style={{ touchAction: 'manipulation' }}
    >
      {children}
    </button>
  );
}

function Stage({ snap, nameOf, mirrorSelf }: { snap: CallSnapshot; nameOf: (p: Participant) => string; mirrorSelf: boolean }) {
  const [swapped, setSwapped] = useState(false);
  const room = snap.room;
  if (!room) return <div className="flex-1" />;

  const local = room.localParticipant;
  const remotes = [...room.remoteParticipants.values()];
  const tiles = tilesFor([...remotes, local], nameOf);
  const screen = tiles.find((t) => t.isScreen);
  const cams = tiles.filter((t) => !t.isScreen);

  if (screen) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-2 md:flex-row">
        <div className="min-h-0 flex-1">
          <ParticipantTile tile={screen} mirrorSelf={mirrorSelf} fit="contain" />
        </div>
        <div className="flex h-28 shrink-0 gap-2 overflow-x-auto md:h-auto md:w-56 md:flex-col md:overflow-y-auto">
          {cams.map((t) => (
            <div key={t.key} className="aspect-video h-full shrink-0 md:h-auto md:w-full">
              <ParticipantTile tile={t} mirrorSelf={mirrorSelf} compact />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (cams.length === 2) {
    const self = cams.find((t) => t.isLocal)!;
    const other = cams.find((t) => !t.isLocal)!;
    const [main, corner]: TileModel[] = swapped ? [self, other] : [other, self];
    return (
      <div className="relative min-h-0 flex-1 p-2">
        <ParticipantTile tile={main!} mirrorSelf={mirrorSelf} />
        <div className="absolute top-4 right-4 aspect-[3/4] w-28 overflow-hidden rounded-md shadow-strong md:aspect-video md:w-56">
          <ParticipantTile tile={corner!} mirrorSelf={mirrorSelf} compact onClick={() => setSwapped((v) => !v)} />
        </div>
      </div>
    );
  }

  const n = cams.length;
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  return (
    <div
      className="grid min-h-0 flex-1 gap-2 p-2"
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoRows: '1fr' }}
    >
      {cams.map((t) => (
        <ParticipantTile key={t.key} tile={t} mirrorSelf={mirrorSelf} compact={n > 4} />
      ))}
    </div>
  );
}

export function CallScreen({ snap, chat, me, title }: { snap: CallSnapshot; chat: ChatSummary | null; me: MeResponse; title: string }) {
  const settings = useCallSettings();
  const now = useNow();
  const [settingsOpen, setSettingsOpen] = useState(false);

  // System back: close the settings sheet first, else minimize — never hang up.
  useBackHandler(settingsOpen, () => setSettingsOpen(false));

  const nameOf = (p: Participant): string => {
    if (p.isLocal) return me.displayName;
    return chat?.members.find((m) => m.id === p.identity)?.displayName ?? p.name ?? 'Someone';
  };

  const micPub = snap.room?.localParticipant.getTrackPublication(Track.Source.Microphone);
  const liveMic = micPub?.track instanceof LocalAudioTrack ? micPub.track.mediaStreamTrack : null;
  const ptt = settings.pushToTalk;

  return (
    <div
      className="fixed inset-0 flex flex-col bg-neutral-950 text-white"
      style={{ zIndex: 120, paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}
      role="dialog"
      aria-label={`Call: ${title}`}
    >
      <header className="flex items-center gap-3 px-3 py-2">
        <button
          type="button"
          onClick={() => callController.setMinimized(true)}
          aria-label="Minimize call"
          className="grid h-10 w-10 place-items-center rounded-pill hover:bg-white/10"
          style={{ touchAction: 'manipulation' }}
        >
          <ChevronDown size={22} />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{title}</p>
          <p className="truncate text-xs text-white/70">{callStatusLine(snap, me.id, now)}</p>
        </div>
      </header>

      <Stage snap={snap} nameOf={nameOf} mirrorSelf={settings.mirrorSelf && callController.facingMode === 'user'} />

      {snap.audioBlocked && (
        <button
          type="button"
          onClick={() => void callController.startAudio()}
          className="mx-auto mb-2 flex items-center gap-2 rounded-pill bg-accent px-4 py-2 text-sm font-medium"
          style={{ touchAction: 'manipulation' }}
        >
          <Volume2 size={16} /> Tap to hear the call
        </button>
      )}

      {ptt && (
        <p className={'mb-1 text-center text-xs ' + (snap.talking ? 'text-emerald-400' : 'text-white/60')}>
          {snap.talking ? 'Talking…' : `Hold ${keyLabel(settings.pushToTalkKey)} to talk`}
        </p>
      )}

      <div className="flex items-center justify-center gap-3 px-3 pt-2 pb-4">
        <ControlButton
          onClick={() => void callController.setMic(!snap.micEnabled)}
          label={snap.micEnabled ? 'Mute microphone' : 'Unmute microphone'}
          active={snap.micEnabled}
        >
          {snap.micEnabled ? <Mic size={22} /> : <MicOff size={22} />}
        </ControlButton>
        <ControlButton
          onClick={() => void callController.setCamera(!snap.cameraEnabled)}
          label={snap.cameraEnabled ? 'Turn camera off' : 'Turn camera on'}
          active={snap.cameraEnabled}
        >
          {snap.cameraEnabled ? <Video size={22} /> : <VideoOff size={22} />}
        </ControlButton>
        {isTouch && snap.cameraEnabled && (
          <ControlButton onClick={() => void callController.flipCamera()} label="Switch camera">
            <SwitchCamera size={22} />
          </ControlButton>
        )}
        {canScreenShare && (
          <ControlButton
            onClick={() => void callController.setScreenShare(!snap.screenSharing)}
            label={snap.screenSharing ? 'Stop sharing' : 'Share screen'}
            active={!snap.screenSharing}
          >
            {snap.screenSharing ? <MonitorOff size={22} /> : <MonitorUp size={22} />}
          </ControlButton>
        )}
        <ControlButton onClick={() => setSettingsOpen(true)} label="Call settings">
          <Settings2 size={22} />
        </ControlButton>
        <ControlButton onClick={() => void callController.hangup()} label="Leave call" danger wide>
          <PhoneOff size={24} />
        </ControlButton>
      </div>

      {settingsOpen && (
        <div className="fixed inset-0 flex items-end justify-center bg-black/50 md:items-center" style={{ zIndex: 130 }} onClick={() => setSettingsOpen(false)}>
          <div
            className="max-h-[85dvh] w-full overflow-y-auto rounded-t-lg bg-surface-raised p-4 shadow-strong md:max-w-lg md:rounded-lg"
            style={{ paddingBottom: 'calc(env(safe-area-inset-bottom) + 1rem)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between text-text-primary">
              <h2 className="font-semibold">Call settings</h2>
              <button type="button" onClick={() => setSettingsOpen(false)} aria-label="Close" className="grid h-8 w-8 place-items-center rounded-pill hover:bg-surface-sunken">
                <X size={18} />
              </button>
            </div>
            <CallSettingsPanel
              liveMicTrack={liveMic}
              subscribeLiveMeter={callController.subscribeMicMeter}
              hasLiveProcessor={callController.hasActiveProcessor()}
              activeMode={snap.activeNoiseMode}
              notice={snap.noiseNotice}
              inCall
            />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Android Picture-in-Picture (docs/NATIVE_APPS.md §4.2): the app's window
 * shrinks to a corner tile, so show one video and nothing to tap — PiP
 * windows take no touches but "expand" and "close".
 */
export function CallPip({ snap, chat, me }: { snap: CallSnapshot; chat: ChatSummary | null; me: MeResponse }) {
  const room = snap.room;
  const nameOf = (p: Participant): string =>
    p.isLocal ? me.displayName : chat?.members.find((m) => m.id === p.identity)?.displayName ?? p.name ?? 'Someone';
  const tiles = room ? tilesFor([...room.remoteParticipants.values(), room.localParticipant], nameOf) : [];
  // A screen share first, then whoever else has video, then anyone else.
  const main =
    tiles.find((t) => t.isScreen && !t.isLocal) ??
    tiles.find((t) => !t.isLocal && t.video) ??
    tiles.find((t) => !t.isLocal) ??
    tiles[0];
  return (
    <div className="fixed inset-0 bg-neutral-950" style={{ zIndex: 120 }} role="dialog" aria-label="Call (picture-in-picture)">
      {main && <ParticipantTile tile={main} mirrorSelf={false} compact />}
    </div>
  );
}
