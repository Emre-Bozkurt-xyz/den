/**
 * One participant's tile on the call stage (docs/CALLS.md §6): their camera or
 * screen share, else an initial avatar; name, mic state, connection quality,
 * and a speaking ring. Reads LiveKit objects directly — the parent re-renders
 * on every Room event (`CallSnapshot.version`).
 */
import { useEffect, useRef, useState } from 'react';
import { MicOff } from 'lucide-react';
import { ConnectionQuality, Track, type Participant, type VideoTrack } from 'livekit-client';
import { chooseVideoFit, type VideoFit } from '../../lib/call/fit';

export interface TileModel {
  key: string;
  participant: Participant;
  isLocal: boolean;
  name: string;
  video: VideoTrack | null;
  isScreen: boolean;
}

/** Camera tiles for everyone, plus a separate tile for each screen share. */
export function tilesFor(participants: Participant[], nameOf: (p: Participant) => string): TileModel[] {
  const out: TileModel[] = [];
  for (const p of participants) {
    const cam = p.getTrackPublication(Track.Source.Camera);
    out.push({
      key: `${p.identity}:cam`,
      participant: p,
      isLocal: p.isLocal,
      name: nameOf(p),
      video: cam && !cam.isMuted && cam.track ? (cam.track as VideoTrack) : null,
      isScreen: false,
    });
    const screen = p.getTrackPublication(Track.Source.ScreenShare);
    if (screen?.track && !screen.isMuted) {
      out.push({
        key: `${p.identity}:screen`,
        participant: p,
        isLocal: p.isLocal,
        name: `${nameOf(p)}'s screen`,
        video: screen.track as VideoTrack,
        isScreen: true,
      });
    }
  }
  return out;
}

/**
 * `auto` (camera tiles): cover unless that would crop off the top and bottom of
 * the frame — a phone's portrait video in a landscape tile (`chooseVideoFit`).
 */
export function VideoView({ track, mirror, fit }: { track: VideoTrack; mirror?: boolean; fit: VideoFit | 'auto' }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [autoFit, setAutoFit] = useState<VideoFit>('cover');
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // attach() registers the element with adaptiveStream, which then sizes
    // the subscribed layer to it and pauses it when hidden.
    track.attach(el);
    return () => {
      track.detach(el);
    };
  }, [track]);
  useEffect(() => {
    const el = ref.current;
    if (!el || fit !== 'auto') return;
    // Re-decide when the frame's shape changes (phone rotated, camera flipped,
    // another simulcast layer) or the tile's does (window resized, layout).
    const update = () => setAutoFit(chooseVideoFit(el.videoWidth, el.videoHeight, el.clientWidth, el.clientHeight));
    update();
    el.addEventListener('resize', update);
    el.addEventListener('loadedmetadata', update);
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('resize', update);
      el.removeEventListener('loadedmetadata', update);
      ro.disconnect();
    };
  }, [fit, track]);
  const shown = fit === 'auto' ? autoFit : fit;
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      className={'h-full w-full ' + (shown === 'cover' ? 'object-cover' : 'object-contain')}
      style={mirror ? { transform: 'scaleX(-1)' } : undefined}
    />
  );
}

function QualityBars({ quality }: { quality: ConnectionQuality }) {
  // Only surface trouble — a wall of green bars is noise. `Unknown` (before
  // the first quality report) is not trouble either.
  if (quality !== ConnectionQuality.Poor && quality !== ConnectionQuality.Lost) return null;
  const level = quality === ConnectionQuality.Poor ? 1 : 0;
  const color = level === 1 ? 'bg-amber-400' : 'bg-red-500';
  return (
    <span className="flex items-end gap-[2px]" aria-label={level === 1 ? 'Poor connection' : 'Connection lost'} title={level === 1 ? 'Poor connection' : 'Connection lost'}>
      {[1, 2, 3].map((b) => (
        <span key={b} className={'w-[3px] rounded-sm ' + (b <= level ? color : 'bg-white/30')} style={{ height: 3 + b * 3 }} />
      ))}
    </span>
  );
}

export function ParticipantTile({
  tile,
  mirrorSelf,
  fit = 'auto',
  compact = false,
  onClick,
}: {
  tile: TileModel;
  mirrorSelf: boolean;
  fit?: VideoFit | 'auto';
  compact?: boolean;
  onClick?: () => void;
}) {
  const p = tile.participant;
  const micPub = p.getTrackPublication(Track.Source.Microphone);
  const micMuted = !micPub || micPub.isMuted;
  const speaking = p.isSpeaking && !tile.isScreen;
  const initial = (tile.name.trim().charAt(0) || '?').toUpperCase();

  return (
    <div
      className={
        'relative h-full w-full overflow-hidden rounded-md bg-neutral-800 transition-shadow ' +
        (speaking ? 'shadow-[0_0_0_3px_var(--accent)]' : '')
      }
      onClick={onClick}
      role={onClick ? 'button' : undefined}
    >
      {tile.video ? (
        <VideoView track={tile.video} mirror={tile.isLocal && !tile.isScreen && mirrorSelf} fit={tile.isScreen ? 'contain' : fit} />
      ) : (
        <div className="grid h-full w-full place-items-center">
          <div
            className={
              'grid place-items-center rounded-pill bg-accent font-bold text-white ' +
              (compact ? 'h-10 w-10 text-base' : 'h-20 w-20 text-3xl md:h-24 md:w-24')
            }
          >
            {initial}
          </div>
        </div>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center gap-1.5 bg-gradient-to-t from-black/60 to-transparent px-2 pt-6 pb-1.5 text-xs text-white">
        {micMuted && !tile.isScreen && <MicOff size={13} className="shrink-0 text-red-400" aria-label="Muted" />}
        <span className="truncate font-medium">{tile.isLocal && !tile.isScreen ? `${tile.name} (you)` : tile.name}</span>
        <span className="ml-auto">
          <QualityBars quality={p.connectionQuality} />
        </span>
      </div>
    </div>
  );
}
