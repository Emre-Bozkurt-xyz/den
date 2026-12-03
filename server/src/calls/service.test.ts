/**
 * Call lifecycle tests (docs/CALLS.md §2) — the service against a real
 * Postgres (same convention as chat/service.test.ts) and an in-memory fake SFU
 * standing in for LiveKit. Every row is scoped to fresh random users and torn
 * down in `after()`.
 *
 * The fake is the point: it lets each test say "LiveKit now reports these
 * identities in the room" and assert the service converges, which is exactly
 * the webhook-plus-reconcile contract the real thing relies on.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { eq, inArray } from 'drizzle-orm';

// env.ts reads process.env at import time; calls need a URL + key pair to be
// "enabled". Set before the dynamic imports below.
process.env.LIVEKIT_URL ??= 'ws://livekit.test';
process.env.LIVEKIT_API_KEY ??= 'test-key';
process.env.LIVEKIT_API_SECRET ??= 'test-secret-test-secret-test-secret';

const { db, closeDb } = await import('../db/index.js');
const { callMembers, calls, chatMembers, chats, messages, users } = await import('../db/schema.js');
const { AppError } = await import('../errors.js');
const { setMediaBackend } = await import('./livekit.js');
const svc = await import('./service.js');
const { getMessagesPage } = await import('../chat/service.js');
type MediaBackend = import('./livekit.js').MediaBackend;

class FakeSfu implements MediaBackend {
  rooms = new Map<string, Set<string>>();
  removed: string[] = [];
  deleted: string[] = [];
  failEnsure = false;
  async ensureRoom(callId: bigint) {
    if (this.failEnsure) throw new Error('sfu down');
    if (!this.rooms.has(callId.toString())) this.rooms.set(callId.toString(), new Set());
  }
  async listIdentities(callId: bigint) {
    const r = this.rooms.get(callId.toString());
    return r ? new Set(r) : null;
  }
  async removeParticipant(callId: bigint, identity: string) {
    this.removed.push(`${callId}:${identity}`);
    this.rooms.get(callId.toString())?.delete(identity);
  }
  async deleteRoom(callId: bigint) {
    this.deleted.push(callId.toString());
    this.rooms.delete(callId.toString());
  }
  async mintToken(callId: bigint, userId: bigint) {
    return `token:${callId}:${userId}`;
  }
  /** Simulate a participant connecting (what LiveKit would then webhook). */
  connect(callId: string, userId: bigint) {
    this.rooms.get(callId)?.add(userId.toString());
  }
  disconnect(callId: string, userId: bigint) {
    this.rooms.get(callId)?.delete(userId.toString());
  }
}

const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
let a: { id: bigint; displayName: string };
let b: { id: bigint; displayName: string };
let c: { id: bigint; displayName: string };
let outsider: bigint;
let dmId: bigint;
let groupId: bigint;
let sfu: FakeSfu;
const chatIds: bigint[] = [];

async function insertUser(tag: string) {
  const username = `call-test-${tag}-${RUN_ID}`;
  const [row] = await db.insert(users).values({ username, displayName: tag.toUpperCase() }).returning();
  return { id: row!.id, displayName: row!.displayName };
}

async function insertChat(isGroup: boolean, memberIds: bigint[]) {
  const [lo, hi] = memberIds[0]! < memberIds[1]! ? [memberIds[0]!, memberIds[1]!] : [memberIds[1]!, memberIds[0]!];
  const [chat] = await db
    .insert(chats)
    .values({ isGroup, dmKey: isGroup ? null : `${lo}:${hi}:${RUN_ID}`, createdBy: memberIds[0]! })
    .returning({ id: chats.id });
  await db.insert(chatMembers).values(memberIds.map((userId) => ({ chatId: chat!.id, userId })));
  chatIds.push(chat!.id);
  return chat!.id;
}

async function joined(callId: string, userId: bigint) {
  sfu.connect(callId, userId);
  await svc.applyWebhook(undefined, { event: 'participant_joined', roomName: `den-call-${callId}`, identity: userId.toString() }, BigInt(callId));
}

async function left(callId: string, userId: bigint) {
  sfu.disconnect(callId, userId);
  await svc.applyWebhook(undefined, { event: 'participant_left', roomName: `den-call-${callId}`, identity: userId.toString() }, BigInt(callId));
}

async function callState(callId: string) {
  const [row] = await db.select().from(calls).where(eq(calls.id, BigInt(callId)));
  return row!;
}

async function endAllOpen() {
  for (const chatId of chatIds) {
    await db.update(calls).set({ endedAt: new Date(), endReason: 'missed' }).where(eq(calls.chatId, chatId));
  }
}

before(async () => {
  a = await insertUser('a');
  b = await insertUser('b');
  c = await insertUser('c');
  outsider = (await insertUser('x')).id;
  dmId = await insertChat(false, [a.id, b.id]);
  groupId = await insertChat(true, [a.id, b.id, c.id]);
});

beforeEach(async () => {
  sfu = new FakeSfu();
  setMediaBackend(sfu);
  await endAllOpen(); // each test starts with no open call in either chat
});

after(async () => {
  const callRows = await db.select({ id: calls.id }).from(calls).where(inArray(calls.chatId, chatIds));
  const ids = callRows.map((r) => r.id);
  if (ids.length) await db.delete(callMembers).where(inArray(callMembers.callId, ids));
  await db.delete(calls).where(inArray(calls.chatId, chatIds));
  await db.delete(messages).where(inArray(messages.chatId, chatIds));
  await db.delete(chatMembers).where(inArray(chatMembers.chatId, chatIds));
  await db.delete(chats).where(inArray(chats.id, chatIds));
  await db.delete(users).where(inArray(users.id, [a.id, b.id, c.id, outsider]));
  setMediaBackend(null);
  await closeDb();
});

describe('start / join', () => {
  test('starting creates a ringing call, its system message and a token', async () => {
    const res = await svc.startOrJoinCall(undefined, a, dmId, true);
    assert.equal(res.call.status, 'ringing');
    assert.equal(res.call.video, true);
    assert.equal(res.call.startedBy, a.id.toString());
    assert.equal(res.url, 'ws://livekit.test');
    assert.equal(res.token, `token:${res.call.id}:${a.id}`);
    assert.ok(sfu.rooms.has(res.call.id), 'room created on the SFU');

    const [msg] = await db.select().from(messages).where(eq(messages.id, BigInt(res.call.messageId)));
    assert.equal(msg!.kind, 'system');
    assert.equal(msg!.body, '📹 Video call');
  });

  test('a second member joins the SAME open call', async () => {
    const first = await svc.startOrJoinCall(undefined, a, dmId, false);
    const second = await svc.startOrJoinCall(undefined, b, dmId, true);
    assert.equal(second.call.id, first.call.id);
    assert.equal(second.call.video, false, 'joining never changes how the call started');
    assert.equal(second.token, `token:${first.call.id}:${b.id}`);
  });

  test('two simultaneous starts converge on one call', async () => {
    const [x, y] = await Promise.all([
      svc.startOrJoinCall(undefined, a, groupId, false),
      svc.startOrJoinCall(undefined, b, groupId, false),
    ]);
    assert.equal(x.call.id, y.call.id);
    const open = await db.select().from(calls).where(eq(calls.chatId, groupId));
    assert.equal(open.filter((r) => !r.endedAt).length, 1);
  });

  test('an unreachable SFU rolls back the call AND its timeline message', async () => {
    sfu.failEnsure = true;
    const before = (await db.select().from(messages).where(eq(messages.chatId, dmId))).length;
    await assert.rejects(svc.startOrJoinCall(undefined, a, dmId, false), (e: unknown) => e instanceof AppError && e.statusCode === 503);
    const afterCount = (await db.select().from(messages).where(eq(messages.chatId, dmId))).length;
    assert.equal(afterCount, before);
  });
});

describe('lifecycle', () => {
  test('1:1 — the other person hanging up ends it as completed, with a duration summary', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await joined(call.id, a.id);
    await joined(call.id, b.id);
    let row = await callState(call.id);
    assert.ok(row.answeredAt, 'answered when the second member connected');

    await left(call.id, a.id);
    row = await callState(call.id);
    assert.equal(row.endReason, 'completed', 'one person left alone ⇒ the call is over');
    assert.ok(sfu.deleted.includes(call.id), 'room deleted on end');
    const [msg] = await db.select().from(messages).where(eq(messages.id, BigInt(call.messageId)));
    assert.match(msg!.body!, /^📞 Voice call · \d+:\d{2}$/);
  });

  test('group — one of three leaving keeps the call going; the next leave ends it', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, groupId, false);
    await joined(call.id, a.id);
    await joined(call.id, b.id);
    await joined(call.id, c.id);
    await left(call.id, c.id);
    assert.equal((await callState(call.id)).endedAt, null, 'two still talking');
    await left(call.id, b.id);
    assert.equal((await callState(call.id)).endReason, 'completed');
  });

  test('a callee answering before the caller connects does not end the call in the gap', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await joined(call.id, b.id); // answered, caller still connecting
    await svc.reconcileOpenCalls(undefined);
    assert.equal((await callState(call.id)).endedAt, null);
    await joined(call.id, a.id);
    assert.equal((await callState(call.id)).endedAt, null);
  });

  test('the only other DM member declining ends it as declined', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await joined(call.id, a.id);
    const info = await svc.declineCall(undefined, b.id, BigInt(call.id));
    assert.equal(info.status, 'ended');
    assert.equal(info.endReason, 'declined');
  });

  test('in a group, one decline does not end the ring', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, groupId, false);
    const info = await svc.declineCall(undefined, b.id, BigInt(call.id));
    assert.equal(info.status, 'ringing');
    assert.deepEqual(info.declined, [b.id.toString()]);
    const all = await svc.declineCall(undefined, c.id, BigInt(call.id));
    assert.equal(all.endReason, 'declined', 'every other member declined');
  });

  test('the starter hanging up before an answer is a missed call', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await joined(call.id, a.id);
    const info = await svc.leaveCall(undefined, a.id, BigInt(call.id));
    assert.equal(info.endReason, 'missed');
  });

  test('the starter cancelling before ever connecting is also missed', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    const info = await svc.leaveCall(undefined, a.id, BigInt(call.id));
    assert.equal(info.endReason, 'missed');
  });

  test('ring timeout ends an unanswered call as missed (reconcile path)', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await joined(call.id, a.id);
    await db.update(calls).set({ startedAt: new Date(Date.now() - 60_000) }).where(eq(calls.id, BigInt(call.id)));
    await svc.reconcileOpenCalls(undefined);
    const row = await callState(call.id);
    assert.equal(row.endReason, 'missed');
  });
});

describe('reconcile', () => {
  test('a lost participant_joined webhook is healed from the SFU list', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    sfu.connect(call.id, a.id);
    sfu.connect(call.id, b.id); // no webhooks at all
    await svc.reconcileOpenCalls(undefined);
    const [info] = (await svc.activeCallsForUser(a.id)).filter((x) => x.id === call.id);
    assert.equal(info!.status, 'active');
    assert.deepEqual([...info!.participants].sort(), [a.id.toString(), b.id.toString()].sort());
  });

  test('a lost participant_left webhook is healed, and an empty answered call ends', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await joined(call.id, a.id);
    await joined(call.id, b.id);
    sfu.disconnect(call.id, a.id);
    sfu.disconnect(call.id, b.id); // no webhooks
    await svc.reconcileOpenCalls(undefined);
    assert.equal((await callState(call.id)).endReason, 'completed');
  });

  test('a non-member identity in the room is kicked, never marked joined', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await joined(call.id, outsider);
    assert.ok(sfu.removed.includes(`${call.id}:${outsider}`));
    const members = await db.select().from(callMembers).where(eq(callMembers.callId, BigInt(call.id)));
    assert.equal(members.some((m) => m.userId === outsider), false);
  });
});

describe('authorization + hydration', () => {
  test('a non-member cannot decline or leave', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, false);
    await assert.rejects(svc.declineCall(undefined, outsider, BigInt(call.id)), (e: unknown) => e instanceof AppError && e.statusCode === 403);
    await assert.rejects(svc.leaveCall(undefined, outsider, BigInt(call.id)), (e: unknown) => e instanceof AppError && e.statusCode === 403);
  });

  test('/calls/active never lists a call from a chat the user is not in', async () => {
    await svc.startOrJoinCall(undefined, a, dmId, false);
    const calls_ = await svc.activeCallsForUser(outsider);
    assert.equal(calls_.length, 0);
  });

  test('message pages carry the call snapshot on its system message', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, dmId, true);
    const page = await getMessagesPage(dmId, null, 10, b.id);
    const msg = page.messages.find((m) => m.id === call.messageId);
    assert.equal(msg?.call?.id, call.id);
    assert.equal(msg?.call?.status, 'ringing');
  });

  test('removeUserFromCalls drops a live participant', async () => {
    const { call } = await svc.startOrJoinCall(undefined, a, groupId, false);
    await joined(call.id, a.id);
    await joined(call.id, b.id);
    await joined(call.id, c.id);
    await svc.removeUserFromCalls(undefined, c.id);
    assert.ok(sfu.removed.includes(`${call.id}:${c.id}`));
    const [info] = (await svc.activeCallsForUser(a.id)).filter((x) => x.id === call.id);
    assert.equal(info!.participants.includes(c.id.toString()), false);
    assert.equal(info!.status, 'active', 'the rest of the call carries on');
  });
});
