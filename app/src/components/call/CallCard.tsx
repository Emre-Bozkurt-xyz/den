/**
 * A call in the chat timeline (docs/CALLS.md §2) — the `kind='system'`
 * message's card. Shows live state for an open call (with Join) and the
 * outcome for an ended one. Main bundle: uses only the light `useCall()`.
 */
import { Phone, PhoneIncoming, PhoneMissed, PhoneOutgoing, Video } from 'lucide-react';
import { callSummaryText, type ChatSummary, type MeResponse, type Message } from '@den/shared';
import { useCall } from '../../lib/call/CallProvider';
import { formatTime } from '../../lib/datetime';

export function CallCard({
  message,
  chat,
  me,
  registerRef,
}: {
  message: Message;
  chat: ChatSummary;
  me: MeResponse;
  registerRef: (id: string, el: HTMLDivElement | null) => void;
}) {
  const { activeCalls, session, join, expand, enabled } = useCall();
  // The live snapshot (from call.state.updated) beats the page's copy.
  const call = activeCalls.find((c) => c.id === message.call?.id) ?? message.call;

  if (!call) {
    // A system message with no call attached (not produced today) — plain text.
    return (
      <div ref={(el) => registerRef(message.id, el)} className="self-center text-xs text-text-secondary">
        {message.body}
      </div>
    );
  }

  const open = call.status !== 'ended';
  const mine = call.startedBy === me.id;
  const starter = chat.members.find((m) => m.id === call.startedBy)?.displayName ?? 'Someone';
  const imInIt = session?.callId === call.id;
  const missed = call.status === 'ended' && (call.endReason === 'missed' || call.endReason === 'declined') && !mine;
  const Icon = call.video ? Video : open ? Phone : missed ? PhoneMissed : mine ? PhoneOutgoing : PhoneIncoming;

  const label = open
    ? call.status === 'ringing'
      ? `${mine ? 'You' : starter} started a ${call.video ? 'video' : 'voice'} call`
      : `${call.video ? 'Video' : 'Voice'} call in progress · ${call.participants.length} in call`
    : callSummaryText(call).replace(/^\S+\s/, ''); // drop the emoji; the icon carries it

  return (
    <div ref={(el) => registerRef(message.id, el)} className="flex justify-center">
      <div
        className={
          'flex max-w-[90%] items-center gap-3 rounded-lg border px-3 py-2 ' +
          (open ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-border bg-surface-raised')
        }
      >
        <div
          className={
            'grid h-9 w-9 shrink-0 place-items-center rounded-pill ' +
            (open ? 'bg-emerald-600 text-white' : missed ? 'bg-red-500/15 text-red-600 dark:text-red-400' : 'bg-surface-sunken text-text-secondary')
          }
        >
          <Icon size={17} />
        </div>
        <div className="min-w-0">
          <p className={'truncate text-sm font-medium ' + (missed ? 'text-red-600 dark:text-red-400' : '')}>{label}</p>
          <p className="text-xs text-text-secondary">{formatTime(message.createdAt)}</p>
        </div>
        {open && enabled && (
          <button
            type="button"
            onClick={() => (imInIt ? expand() : join(chat.id, false))}
            className="ml-1 shrink-0 rounded-pill bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white"
            style={{ touchAction: 'manipulation' }}
          >
            {imInIt ? 'Return' : 'Join'}
          </button>
        )}
      </div>
    </div>
  );
}
