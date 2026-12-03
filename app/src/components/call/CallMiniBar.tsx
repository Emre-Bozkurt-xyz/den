/**
 * The call, minimized (docs/CALLS.md §6). Mobile: a pill floating above the
 * composer/tab bar. Desktop: a small card bottom-right showing whoever is
 * speaking. Tap either to return to the full call; hang up from either.
 */
import { Maximize2, Mic, MicOff, PhoneOff } from 'lucide-react';
import type { MeResponse } from '@den/shared';
import { Track, type Participant, type VideoTrack } from 'livekit-client';
import { callController, type CallSnapshot } from '../../lib/call/controller';
import { useIsMobile } from '../../hooks/useIsMobile';
import { VideoView } from './ParticipantTile';
import { callStatusLine, useNow } from './CallScreen';

function featured(snap: CallSnapshot): Participant | null {
  const room = snap.room;
  if (!room) return null;
  const remotes = [...room.remoteParticipants.values()];
  return room.activeSpeakers.find((p) => !p.isLocal) ?? remotes[0] ?? null;
}

export function CallMiniBar({ snap, me, title }: { snap: CallSnapshot; me: MeResponse; title: string }) {
  const isMobile = useIsMobile();
  const now = useNow();
  const status = callStatusLine(snap, me.id, now);
  const expand = () => callController.setMinimized(false);

  if (isMobile) {
    return (
      <div
        className="fixed inset-x-0 flex justify-center px-3"
        style={{ zIndex: 115, bottom: 'calc(env(safe-area-inset-bottom) + 76px)' }}
      >
        <div className="flex items-center gap-2 rounded-pill bg-emerald-600 py-1.5 pr-1.5 pl-4 text-white shadow-strong">
          <button type="button" onClick={expand} className="flex min-w-0 items-center gap-2 text-sm" style={{ touchAction: 'manipulation' }}>
            <span className="h-2 w-2 shrink-0 animate-pulse rounded-pill bg-white" aria-hidden />
            <span className="max-w-[40vw] truncate font-medium">{title}</span>
            <span className="tabular-nums opacity-90">{status}</span>
          </button>
          <button
            type="button"
            onClick={() => void callController.setMic(!snap.micEnabled)}
            aria-label={snap.micEnabled ? 'Mute' : 'Unmute'}
            className="grid h-8 w-8 place-items-center rounded-pill bg-white/20"
            style={{ touchAction: 'manipulation' }}
          >
            {snap.micEnabled ? <Mic size={15} /> : <MicOff size={15} />}
          </button>
          <button
            type="button"
            onClick={() => void callController.hangup()}
            aria-label="Leave call"
            className="grid h-8 w-8 place-items-center rounded-pill bg-red-600"
            style={{ touchAction: 'manipulation' }}
          >
            <PhoneOff size={15} />
          </button>
        </div>
      </div>
    );
  }

  const p = featured(snap);
  const cam = p?.getTrackPublication(Track.Source.Camera);
  const video = cam && !cam.isMuted && cam.track ? (cam.track as VideoTrack) : null;

  return (
    <div className="fixed right-4 bottom-4 w-72 overflow-hidden rounded-lg bg-neutral-900 text-white shadow-strong" style={{ zIndex: 115 }}>
      <button type="button" onClick={expand} className="relative block aspect-video w-full bg-neutral-800" aria-label="Return to call">
        {video ? (
          <VideoView track={video} fit="cover" />
        ) : (
          <div className="grid h-full place-items-center">
            <div className="grid h-14 w-14 place-items-center rounded-pill bg-accent text-2xl font-bold">
              {(p?.name || title).charAt(0).toUpperCase()}
            </div>
          </div>
        )}
        <Maximize2 size={16} className="absolute top-2 right-2 opacity-80" />
      </button>
      <div className="flex items-center gap-2 px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{title}</p>
          <p className="truncate text-xs tabular-nums text-white/70">{status}</p>
        </div>
        <button
          type="button"
          onClick={() => void callController.setMic(!snap.micEnabled)}
          aria-label={snap.micEnabled ? 'Mute' : 'Unmute'}
          className={'grid h-9 w-9 place-items-center rounded-pill ' + (snap.micEnabled ? 'bg-white/15' : 'bg-white text-neutral-900')}
        >
          {snap.micEnabled ? <Mic size={16} /> : <MicOff size={16} />}
        </button>
        <button type="button" onClick={() => void callController.hangup()} aria-label="Leave call" className="grid h-9 w-9 place-items-center rounded-pill bg-red-600">
          <PhoneOff size={16} />
        </button>
      </div>
    </div>
  );
}
