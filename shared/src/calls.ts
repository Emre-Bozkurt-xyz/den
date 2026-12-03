/**
 * Calls (docs/CALLS.md) — voice + video over a self-hosted LiveKit SFU.
 *
 * Den owns *who may be in which call* (tokens are minted only after
 * `assertMember`) and *what the call's state is* (Postgres, kept true by
 * LiveKit webhooks + a reconcile loop). LiveKit owns the media. These DTOs are
 * the only call shapes either side may use.
 */

/** `ringing` — open, nobody but the starter has joined yet.
 *  `active`  — open, at least one other member has joined at some point.
 *  `ended`   — closed; `endReason` says how. */
export type CallStatus = 'ringing' | 'active' | 'ended';

/** `completed` — someone answered, then everyone left.
 *  `missed`    — the ring timed out, or the starter hung up before anyone answered.
 *  `declined`  — every other member declined before anyone answered. */
export type CallEndReason = 'completed' | 'missed' | 'declined';

export interface CallInfo {
  id: string;
  chatId: string;
  /** The `kind='system'` timeline message that represents this call. */
  messageId: string;
  startedBy: string;
  /** Started as a video call — a hint for the callee's ring UI and their
   *  default camera state, nothing more. Anyone may turn video on or off. */
  video: boolean;
  status: CallStatus;
  endReason: CallEndReason | null;
  startedAt: string;
  /** First moment a second member joined; null while ringing / if missed. */
  answeredAt: string | null;
  endedAt: string | null;
  /** User ids currently connected to the call's media room. */
  participants: string[];
  /** User ids who declined this call's ring. */
  declined: string[];
}

/** POST /chats/:id/call */
export interface StartCallRequest {
  /** Start with the camera on. Ignored when joining an already-open call. */
  video?: boolean;
}

/** POST /chats/:id/call → join credentials for the chat's open call
 *  (created if there was none). `url` is the LiveKit signaling URL. */
export interface JoinCallResponse {
  call: CallInfo;
  url: string;
  token: string;
}

/** GET /calls/active — every open call in a chat the caller belongs to. */
export interface ActiveCallsResponse {
  calls: CallInfo[];
}

/** POST /calls/:id/decline | /leave */
export interface CallResponse {
  call: CallInfo;
}

export const CallLimits = {
  /** A call nobody else joins within this long ends as `missed`. Also the
   *  call push's TTL — a ring delivered after this is noise. */
  ringTimeoutMs: 45_000,
  /** Mirrors LiveKit `room.max_participants` on the VPS. */
  maxParticipants: 16,
} as const;

/** LiveKit room name for a call. Shared so the webhook handler and the token
 *  minter cannot disagree about it. */
export function callRoomName(callId: string | bigint): string {
  return `den-call-${callId}`;
}

/** Inverse of `callRoomName`; null for any room Den didn't name. */
export function callIdFromRoomName(room: string): string | null {
  const m = /^den-call-(\d{1,19})$/.exec(room);
  return m ? m[1]! : null;
}

/** Human summary stored as the call message's `body`, so chat-list previews,
 *  reply quotes and pushes need no call-specific code. */
export function callSummaryText(call: Pick<CallInfo, 'video' | 'status' | 'endReason' | 'answeredAt' | 'endedAt'>): string {
  const icon = call.video ? '📹' : '📞';
  const kind = call.video ? 'Video call' : 'Voice call';
  if (call.status !== 'ended') return `${icon} ${kind}`;
  if (call.endReason === 'missed') return `${icon} Missed ${kind.toLowerCase()}`;
  if (call.endReason === 'declined') return `${icon} Declined ${kind.toLowerCase()}`;
  if (call.answeredAt && call.endedAt) {
    const secs = Math.max(0, Math.round((Date.parse(call.endedAt) - Date.parse(call.answeredAt)) / 1000));
    return `${icon} ${kind} · ${formatCallDuration(secs)}`;
  }
  return `${icon} ${kind}`;
}

/** 0:42 · 12:04 · 1:02:09 */
export function formatCallDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`;
}
