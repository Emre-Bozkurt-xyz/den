/**
 * The ring (docs/CALLS.md §2 "Branch point"). This is the ONE place calls
 * branch on `chat.isGroup` — the sanctioned branch point (PROJECT.md §15):
 * a DM rings full-screen like a phone call; a group gets a join banner that
 * doesn't take over the screen. The server side is identical for both.
 */
import { Phone, PhoneOff, Video, X } from 'lucide-react';
import type { CallInfo, ChatSummary, MeResponse } from '@den/shared';
import { chatDisplayName } from '../../lib/chats';

export function IncomingCall({
  call,
  chat,
  me,
  onAnswer,
  onDecline,
  onDismiss,
}: {
  call: CallInfo;
  chat: ChatSummary | null;
  me: MeResponse;
  onAnswer: (video: boolean) => void;
  onDecline: () => void;
  onDismiss: () => void;
}) {
  const starter = chat?.members.find((m) => m.id === call.startedBy)?.displayName ?? 'Someone';
  const kind = call.video ? 'video call' : 'voice call';

  if (chat?.isGroup) {
    const name = chatDisplayName(chat, me.id);
    return (
      <div
        className="fixed inset-x-0 top-0 flex justify-center px-3"
        style={{ zIndex: 125, paddingTop: 'calc(env(safe-area-inset-top) + 0.5rem)' }}
        role="alertdialog"
        aria-label={`${starter} started a ${kind} in ${name}`}
      >
        <div className="flex w-full max-w-md items-center gap-3 rounded-lg bg-surface-raised p-3 text-text-primary shadow-strong">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-pill bg-emerald-600 text-white">
            {call.video ? <Video size={18} /> : <Phone size={18} />}
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{name}</p>
            <p className="truncate text-xs text-text-secondary">
              {starter} started a {kind}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onAnswer(false)}
            className="rounded-pill bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white"
            style={{ touchAction: 'manipulation' }}
          >
            Join
          </button>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-pill text-text-secondary hover:bg-surface-sunken"
            style={{ touchAction: 'manipulation' }}
          >
            <X size={16} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 flex flex-col items-center justify-between bg-neutral-950 text-white"
      style={{ zIndex: 125, paddingTop: 'calc(env(safe-area-inset-top) + 4rem)', paddingBottom: 'calc(env(safe-area-inset-bottom) + 3rem)' }}
      role="alertdialog"
      aria-label={`Incoming ${kind} from ${starter}`}
    >
      <div className="flex flex-col items-center gap-4">
        <div className="relative">
          <span className="absolute inset-0 animate-ping rounded-pill bg-accent/40" aria-hidden />
          <div className="relative grid h-28 w-28 place-items-center rounded-pill bg-accent text-5xl font-bold">
            {(starter.charAt(0) || '?').toUpperCase()}
          </div>
        </div>
        <p className="text-2xl font-semibold">{starter}</p>
        <p className="text-sm text-white/70">Incoming {kind}…</p>
      </div>
      <div className="flex items-center gap-10">
        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={onDecline}
            aria-label="Decline"
            className="grid h-16 w-16 place-items-center rounded-pill bg-red-600 hover:bg-red-500"
            style={{ touchAction: 'manipulation' }}
          >
            <PhoneOff size={26} />
          </button>
          <span className="text-xs text-white/70">Decline</span>
        </div>
        <div className="flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={() => onAnswer(false)}
            aria-label="Answer"
            className="grid h-16 w-16 place-items-center rounded-pill bg-emerald-600 hover:bg-emerald-500"
            style={{ touchAction: 'manipulation' }}
          >
            <Phone size={26} />
          </button>
          <span className="text-xs text-white/70">Answer</span>
        </div>
        {call.video && (
          <div className="flex flex-col items-center gap-2">
            <button
              type="button"
              onClick={() => onAnswer(true)}
              aria-label="Answer with video"
              className="grid h-16 w-16 place-items-center rounded-pill bg-emerald-600 hover:bg-emerald-500"
              style={{ touchAction: 'manipulation' }}
            >
              <Video size={26} />
            </button>
            <span className="text-xs text-white/70">Video</span>
          </div>
        )}
      </div>
    </div>
  );
}
