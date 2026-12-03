/**
 * Call lifecycle (docs/CALLS.md §2). Postgres is the truth for call state;
 * LiveKit carries the media and is the truth for *who is connected*, which
 * reaches us two ways:
 *
 *   1. webhooks (`participant_joined` / `participant_left` / `room_finished`)
 *      — fast, but deliverable at most once and possibly never;
 *   2. `reconcileCall` — reads the room's participant list and repairs every
 *      `in_call` flag. Runs on a 15s loop, once at boot, and when a ring timer
 *      fires, so a lost webhook or an api restart costs seconds, not a call
 *      stuck "in progress" forever.
 *
 * Clients never report call presence. `POST /calls/:id/leave` is a fast path
 * that the reconciler would reach anyway.
 *
 * Every mutation ends in `broadcast` (`call.state.updated`, full snapshot, to
 * the chat room) so clients only ever replace state, never merge it.
 *
 * ⚠️ No branch on `chats.is_group` anywhere in here (PROJECT.md §15). "Every
 * other member declined" is the same rule for a DM (one other member) and a
 * group (N); the ring UX difference lives in the client.
 */
import type { Server as IOServer } from 'socket.io';
import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  CallLimits,
  WsType,
  callSummaryText,
  makeEnvelope,
  type CallEndReason,
  type CallInfo,
  type CallStatus,
  type JoinCallResponse,
  type Message as MessageDto,
} from '@den/shared';
import { db } from '../db/index.js';
import { callMembers, calls, chatMembers, messages } from '../db/schema.js';
import { assertMember, isMember } from '../chat/membership.js';
import { AppError, notFound, unavailable } from '../errors.js';
import { toMessage } from '../mappers.js';
import { chatRoom } from '../realtime/rooms.js';
import { notifyCallMissed, notifyCallRing } from '../push/notify.js';
import { livekitClientUrl, mediaBackend } from './livekit.js';

type CallRow = typeof calls.$inferSelect;
type MemberRow = typeof callMembers.$inferSelect;

export const RECONCILE_INTERVAL_MS = 15_000;

// ─── mapping ────────────────────────────────────────────────────────────────

function statusOf(row: CallRow): CallStatus {
  if (row.endedAt) return 'ended';
  return row.answeredAt ? 'active' : 'ringing';
}

export function toCallInfo(row: CallRow, members: MemberRow[]): CallInfo {
  return {
    id: row.id.toString(),
    chatId: row.chatId.toString(),
    messageId: row.messageId?.toString() ?? '',
    startedBy: row.startedBy.toString(),
    video: row.video,
    status: statusOf(row),
    endReason: (row.endReason as CallEndReason | null) ?? null,
    startedAt: row.startedAt.toISOString(),
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    participants: row.endedAt ? [] : members.filter((m) => m.inCall).map((m) => m.userId.toString()),
    declined: members.filter((m) => m.declinedAt).map((m) => m.userId.toString()),
  };
}

async function membersByCall(callIds: bigint[]): Promise<Map<string, MemberRow[]>> {
  const out = new Map<string, MemberRow[]>();
  if (callIds.length === 0) return out;
  const rows = await db.select().from(callMembers).where(inArray(callMembers.callId, callIds));
  for (const r of rows) {
    const key = r.callId.toString();
    const list = out.get(key);
    if (list) list.push(r);
    else out.set(key, [r]);
  }
  return out;
}

async function callRow(callId: bigint): Promise<CallRow | null> {
  const rows = await db.select().from(calls).where(eq(calls.id, callId)).limit(1);
  return rows[0] ?? null;
}

async function callInfo(row: CallRow): Promise<CallInfo> {
  const members = await membersByCall([row.id]);
  return toCallInfo(row, members.get(row.id.toString()) ?? []);
}

/** Batch-hydrate `Message.call` on the system messages of a page. Mutates. */
export async function attachCalls(dtos: MessageDto[]): Promise<void> {
  const ids = dtos.filter((m) => m.kind === 'system').map((m) => BigInt(m.id));
  if (ids.length === 0) return;
  const rows = await db.select().from(calls).where(inArray(calls.messageId, ids));
  if (rows.length === 0) return;
  const members = await membersByCall(rows.map((r) => r.id));
  const byMessage = new Map(rows.map((r) => [r.messageId!.toString(), toCallInfo(r, members.get(r.id.toString()) ?? [])]));
  for (const m of dtos) {
    const info = byMessage.get(m.id);
    if (info) m.call = info;
  }
}

/** GET /calls/active — open calls in every chat the user belongs to. */
export async function activeCallsForUser(userId: bigint): Promise<CallInfo[]> {
  const rows = await db
    .select({ call: calls })
    .from(calls)
    .innerJoin(chatMembers, and(eq(chatMembers.chatId, calls.chatId), eq(chatMembers.userId, userId)))
    .where(isNull(calls.endedAt));
  const members = await membersByCall(rows.map((r) => r.call.id));
  return rows.map((r) => toCallInfo(r.call, members.get(r.call.id.toString()) ?? []));
}

function broadcast(io: IOServer | undefined, info: CallInfo): void {
  io?.to(chatRoom(info.chatId)).emit('ws', makeEnvelope(WsType.CallStateUpdated, { call: info }));
}

/** Fire-and-forget with the rejection logged — a failed side effect (push,
 *  room delete) must never take the request or the process down. */
function background(label: string, work: Promise<unknown>): void {
  work.catch((err) => console.error(`calls ${label} failed:`, err instanceof Error ? err.message : err));
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/** LiveKit being down is "calls unavailable", not an internal error. */
async function sfu<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof AppError) throw err;
    console.error('calls: LiveKit request failed:', err instanceof Error ? err.message : err);
    throw unavailable('Calls are unreachable right now — try again in a moment');
  }
}

// ─── ring timers ────────────────────────────────────────────────────────────

const ringTimers = new Map<string, NodeJS.Timeout>();

function scheduleRingTimeout(io: IOServer | undefined, callId: bigint): void {
  clearRingTimeout(callId);
  const t = setTimeout(() => {
    ringTimers.delete(callId.toString());
    background('ring timeout', reconcileById(io, callId));
  }, CallLimits.ringTimeoutMs + 500);
  t.unref();
  ringTimers.set(callId.toString(), t);
}

function clearRingTimeout(callId: bigint): void {
  const t = ringTimers.get(callId.toString());
  if (t) clearTimeout(t);
  ringTimers.delete(callId.toString());
}

// ─── start / join ───────────────────────────────────────────────────────────

/**
 * POST /chats/:id/call. Joins the chat's open call, or starts one. The caller
 * must already have passed `assertMember` (the route does it).
 *
 * Concurrency: two members starting at once both miss the open-call lookup and
 * both insert; `calls_one_open_per_chat` fails the second insert, whose caller
 * loops and joins the first. The room is created INSIDE the insert
 * transaction, so an unreachable SFU rolls back the call and its timeline
 * message together — no orphan "📞 Voice call" in history for a call that
 * could never connect.
 */
export async function startOrJoinCall(
  io: IOServer | undefined,
  user: { id: bigint; displayName: string },
  chatId: bigint,
  video: boolean,
): Promise<JoinCallResponse> {
  const backend = mediaBackend(); // 503 before touching anything when calls are off
  const url = livekitClientUrl();

  for (let attempt = 0; attempt < 3; attempt++) {
    const open = (await db.select().from(calls).where(and(eq(calls.chatId, chatId), isNull(calls.endedAt))).limit(1))[0];
    if (open) {
      // Re-ensure: idempotent, and covers a room LiveKit already reaped.
      await sfu(() => backend.ensureRoom(open.id));
      const token = await backend.mintToken(open.id, user.id, user.displayName);
      return { call: await callInfo(open), url, token };
    }

    let created: { call: CallRow; message: typeof messages.$inferSelect };
    try {
      created = await db.transaction(async (tx) => {
        const body = callSummaryText({ video, status: 'ringing', endReason: null, answeredAt: null, endedAt: null });
        const [message] = await tx.insert(messages).values({ chatId, senderId: user.id, kind: 'system', body }).returning();
        const [call] = await tx
          .insert(calls)
          .values({ chatId, startedBy: user.id, messageId: message!.id, video })
          .returning();
        await sfu(() => backend.ensureRoom(call!.id));
        return { call: call!, message: message! };
      });
    } catch (err) {
      if (isUniqueViolation(err)) continue; // someone else started it — join theirs
      throw err;
    }

    const info = toCallInfo(created.call, []);
    const dto = toMessage(created.message, [], null, [], null);
    dto.call = info;
    io?.to(chatRoom(chatId)).emit('ws', makeEnvelope(WsType.MessageNew, { message: dto }));
    broadcast(io, info);
    scheduleRingTimeout(io, created.call.id);
    background('ring push', notifyCallRing(info));

    const token = await backend.mintToken(created.call.id, user.id, user.displayName);
    return { call: info, url, token };
  }
  // Three consecutive races for one chat would mean something is badly wrong.
  throw unavailable('Could not start the call — try again');
}

// ─── presence (webhook + reconcile) ─────────────────────────────────────────

/** Parse a LiveKit identity back into a user id; Den mints them as decimal ids. */
function userIdFromIdentity(identity: string): bigint | null {
  return /^\d{1,19}$/.test(identity) ? BigInt(identity) : null;
}

/** A participant connected. Returns true if anything changed. */
async function markJoined(io: IOServer | undefined, row: CallRow, userId: bigint): Promise<boolean> {
  if (row.endedAt) return false;
  // Tokens are only ever minted for members, but a member could have been
  // removed since (or the token stolen) — membership is checked continuously.
  if (!(await isMember(userId, row.chatId))) {
    background('kick non-member', mediaBackend().removeParticipant(row.id, userId.toString()));
    return false;
  }
  const now = new Date();
  await db
    .insert(callMembers)
    .values({ callId: row.id, userId, inCall: true, joinedAt: now })
    .onConflictDoUpdate({
      target: [callMembers.callId, callMembers.userId],
      set: { inCall: true, joinedAt: sql`coalesce(${callMembers.joinedAt}, now())`, leftAt: null },
    });
  if (userId !== row.startedBy && !row.answeredAt) {
    const [answered] = await db
      .update(calls)
      .set({ answeredAt: now })
      .where(and(eq(calls.id, row.id), isNull(calls.answeredAt), isNull(calls.endedAt)))
      .returning();
    if (answered) {
      row.answeredAt = answered.answeredAt;
      clearRingTimeout(row.id);
    }
  }
  return true;
}

/** A participant disconnected. Returns true if their flag flipped. */
async function markLeft(row: CallRow, userId: bigint): Promise<boolean> {
  const changed = await db
    .update(callMembers)
    .set({ inCall: false, leftAt: new Date() })
    .where(and(eq(callMembers.callId, row.id), eq(callMembers.userId, userId), eq(callMembers.inCall, true)))
    .returning({ userId: callMembers.userId });
  return changed.length > 0;
}

/**
 * End the call once it's over:
 *  - answered, and one or fewer people remain → completed. Phone semantics:
 *    when the other person hangs up, the call is over — and the same rule
 *    for a group means the last person isn't left talking to nobody. One rule
 *    for every chat (no DM branch, PROJECT.md §15). A network blip doesn't
 *    trip it: LiveKit's 20s departure timeout keeps a dropped participant in
 *    the room while they reconnect, so `participant_left` means really gone.
 *  - never answered, and the starter connected then left → missed (cancelled).
 * A call nobody has connected to yet is left alone — the starter may still be
 * connecting — and the ring timeout owns that case.
 */
async function endIfEmpty(io: IOServer | undefined, row: CallRow): Promise<boolean> {
  if (row.endedAt) return false;
  const members = (await membersByCall([row.id])).get(row.id.toString()) ?? [];
  const connected = members.filter((m) => m.inCall).length;
  if (row.answeredAt) {
    // "One left" only counts once two people have actually been connected —
    // a callee who answers before the caller's own connection finishes must
    // not end the call in the gap. An empty answered call always ends.
    const everConnected = members.filter((m) => m.joinedAt).length;
    const over = connected === 0 || (connected <= 1 && everConnected >= 2);
    return over && (await endCall(io, row.id, 'completed')) !== null;
  }
  if (connected > 0) return false;
  const starter = members.find((m) => m.userId === row.startedBy);
  // The starter connected and then left before anyone answered: cancelled.
  if (starter?.joinedAt) return (await endCall(io, row.id, 'missed')) !== null;
  return false;
}

/** Ring expired with nobody answering: declined if every other member said
 *  so, missed otherwise. */
async function endUnanswered(io: IOServer | undefined, row: CallRow): Promise<void> {
  const reason = (await everyoneElseDeclined(row)) ? 'declined' : 'missed';
  await endCall(io, row.id, reason);
}

async function everyoneElseDeclined(row: CallRow): Promise<boolean> {
  const others = await db
    .select({ userId: chatMembers.userId })
    .from(chatMembers)
    .where(and(eq(chatMembers.chatId, row.chatId), ne(chatMembers.userId, row.startedBy)));
  if (others.length === 0) return false;
  const members = (await membersByCall([row.id])).get(row.id.toString()) ?? [];
  const declined = new Set(members.filter((m) => m.declinedAt).map((m) => m.userId.toString()));
  return others.every((o) => declined.has(o.userId.toString()));
}

/**
 * Close a call. Guarded on `ended_at IS NULL`, so concurrent enders (webhook,
 * reconcile, decline) resolve to exactly one winner; the rest get null.
 */
export async function endCall(io: IOServer | undefined, callId: bigint, reason: CallEndReason): Promise<CallInfo | null> {
  const [ended] = await db
    .update(calls)
    .set({ endedAt: new Date(), endReason: reason })
    .where(and(eq(calls.id, callId), isNull(calls.endedAt)))
    .returning();
  if (!ended) return null;
  clearRingTimeout(callId);
  await db
    .update(callMembers)
    .set({ inCall: false, leftAt: new Date() })
    .where(and(eq(callMembers.callId, callId), eq(callMembers.inCall, true)));

  const members = (await membersByCall([callId])).get(callId.toString()) ?? [];
  const info = toCallInfo(ended, members);
  if (ended.messageId) {
    await db.update(messages).set({ body: callSummaryText(info) }).where(eq(messages.id, ended.messageId));
  }
  broadcast(io, info);
  background('delete room', mediaBackend().deleteRoom(callId));

  // Everyone who was rung and neither answered nor declined still has a
  // "… is calling" notification on screen: replace it.
  const answeredOrDeclined = new Set(members.filter((m) => m.joinedAt || m.declinedAt).map((m) => m.userId.toString()));
  if (io) background('missed push', notifyCallMissed(io, info, (id) => !answeredOrDeclined.has(id)));
  return info;
}

/**
 * Bring one call in line with LiveKit's participant list. The single
 * correctness path every other trigger (webhook, ring timer, loop) converges
 * on.
 */
async function reconcileCall(io: IOServer | undefined, row: CallRow): Promise<void> {
  if (row.endedAt) return;
  const backend = mediaBackend();
  const present = (await backend.listIdentities(row.id)) ?? new Set<string>();
  const members = (await membersByCall([row.id])).get(row.id.toString()) ?? [];
  let changed = false;

  for (const identity of present) {
    const userId = userIdFromIdentity(identity);
    if (userId === null) continue;
    const m = members.find((x) => x.userId === userId);
    if (!m?.inCall) changed = (await markJoined(io, row, userId)) || changed;
  }
  for (const m of members) {
    if (m.inCall && !present.has(m.userId.toString())) changed = (await markLeft(row, m.userId)) || changed;
  }

  if (!row.answeredAt && Date.now() - row.startedAt.getTime() > CallLimits.ringTimeoutMs) {
    await endUnanswered(io, row);
    return;
  }
  if (await endIfEmpty(io, row)) return;
  if (changed) broadcast(io, await callInfo(row));
}

async function reconcileById(io: IOServer | undefined, callId: bigint): Promise<void> {
  const row = await callRow(callId);
  if (row) await reconcileCall(io, row);
}

/** One pass over every open call. Errors are per call, never fatal. */
export async function reconcileOpenCalls(io: IOServer | undefined): Promise<void> {
  const open = await db.select().from(calls).where(isNull(calls.endedAt));
  for (const row of open) {
    await reconcileCall(io, row).catch((err) =>
      console.error(`calls reconcile ${row.id} failed:`, err instanceof Error ? err.message : err),
    );
  }
}

/** Boot pass + 15s loop. Returns a stop function (tests, shutdown). */
export function startCallReconciler(io: IOServer, intervalMs = RECONCILE_INTERVAL_MS): () => void {
  const tick = () => background('reconcile', reconcileOpenCalls(io));
  const first = setTimeout(tick, 2_000);
  const loop = setInterval(tick, intervalMs);
  first.unref();
  loop.unref();
  return () => {
    clearTimeout(first);
    clearInterval(loop);
  };
}

// ─── webhook ────────────────────────────────────────────────────────────────

export interface CallWebhookEvent {
  event: string;
  roomName: string | null;
  identity: string | null;
}

/** Apply one verified LiveKit webhook event. Unknown rooms/events: ignored. */
export async function applyWebhook(io: IOServer | undefined, ev: CallWebhookEvent, callId: bigint): Promise<void> {
  const row = await callRow(callId);
  if (!row || row.endedAt) return;
  const userId = ev.identity ? userIdFromIdentity(ev.identity) : null;

  switch (ev.event) {
    case 'participant_joined':
      if (userId !== null && (await markJoined(io, row, userId))) broadcast(io, await callInfo(row));
      return;
    case 'participant_left':
      if (userId !== null && (await markLeft(row, userId)) && !(await endIfEmpty(io, row))) {
        broadcast(io, await callInfo(row));
      }
      return;
    case 'room_finished':
      // LiveKit reaped the room (empty timeout). Let the reconciler decide —
      // it knows whether this is an unanswered ring or a finished call.
      await reconcileCall(io, row);
      return;
    default:
      return;
  }
}

// ─── decline / leave / kick ─────────────────────────────────────────────────

async function memberCallOrThrow(userId: bigint, callId: bigint): Promise<CallRow> {
  const row = await callRow(callId);
  if (!row) throw notFound('Call not found');
  await assertMember(userId, row.chatId);
  return row;
}

/** POST /calls/:id/decline. The starter "declining" is a cancel. */
export async function declineCall(io: IOServer | undefined, userId: bigint, callId: bigint): Promise<CallInfo> {
  const row = await memberCallOrThrow(userId, callId);
  if (row.endedAt) return callInfo(row);
  if (userId === row.startedBy) return leaveCall(io, userId, callId);

  await db
    .insert(callMembers)
    .values({ callId: row.id, userId, declinedAt: new Date() })
    .onConflictDoUpdate({ target: [callMembers.callId, callMembers.userId], set: { declinedAt: new Date() } });

  if (!row.answeredAt && (await everyoneElseDeclined(row))) {
    const ended = await endCall(io, row.id, 'declined');
    if (ended) return ended;
  }
  const info = await callInfo(row);
  broadcast(io, info);
  return info;
}

/** POST /calls/:id/leave — the fast path; the webhook/reconciler would get here too. */
export async function leaveCall(io: IOServer | undefined, userId: bigint, callId: bigint): Promise<CallInfo> {
  const row = await memberCallOrThrow(userId, callId);
  if (row.endedAt) return callInfo(row);

  // Drop the media connection too, so a client that only half-hung-up can't
  // keep publishing into a call it has "left".
  background('kick on leave', mediaBackend().removeParticipant(row.id, userId.toString()));
  await markLeft(row, userId);

  // The starter cancelling a ring they never connected to (hung up while
  // still connecting) — nothing would ever mark them joined-then-left.
  if (!row.answeredAt && userId === row.startedBy) {
    const ended = await endCall(io, row.id, 'missed');
    if (ended) return ended;
  }
  if (await endIfEmpty(io, row)) {
    const fresh = await callRow(callId);
    return callInfo(fresh ?? row);
  }
  const info = await callInfo(row);
  broadcast(io, info);
  return info;
}

/**
 * Remove a user from every live call (account disabled, session revoked).
 * Membership checks happen at token mint; this is what makes revocation reach
 * media that is already flowing.
 */
export async function removeUserFromCalls(io: IOServer | undefined, userId: bigint): Promise<void> {
  const rows = await db
    .select({ call: calls })
    .from(calls)
    .innerJoin(callMembers, and(eq(callMembers.callId, calls.id), eq(callMembers.userId, userId), eq(callMembers.inCall, true)))
    .where(isNull(calls.endedAt));
  for (const { call } of rows) {
    await mediaBackend().removeParticipant(call.id, userId.toString());
    if ((await markLeft(call, userId)) && !(await endIfEmpty(io, call))) broadcast(io, await callInfo(call));
  }
}
