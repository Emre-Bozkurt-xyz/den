/**
 * Calls — scripted multi-account flow (docs/CALLS.md §8, PROJECT.md §16).
 *
 * Runs against a live dev API wired to a REAL LiveKit (the compose `livekit`
 * service, profile dev): tokens are validated by LiveKit itself, rooms are
 * created/deleted on it for real. Participant presence is driven with
 * correctly-signed webhooks — the exact input LiveKit sends — so every state
 * transition is exercised without needing WebRTC in Node. (The browser E2E
 * covers real media.)
 *
 *   PROBE_INVITES=<c1>,<c2>,<c3>,<c4> \
 *   LIVEKIT_URL=ws://localhost:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=… \
 *   npx tsx server/src/scripts/probe-calls.ts http://localhost:3000
 *
 * ⚠️ Dev stack only.
 */
import { createHash, randomBytes } from 'node:crypto';
import { io as ioClient, type Socket } from 'socket.io-client';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';
import { CallLimits, WsType, callRoomName, makeEnvelope, type CallInfo, type WsEnvelope } from '@den/shared';

const base = (process.argv[2] ?? 'http://localhost:3000').replace(/\/+$/, '');
const lkUrl = process.env.LIVEKIT_URL ?? 'ws://localhost:7880';
const lkHttp = lkUrl.replace(/^ws/, 'http');
const lkKey = process.env.LIVEKIT_API_KEY ?? 'devkey';
const lkSecret = process.env.LIVEKIT_API_SECRET ?? '';
const rooms = new RoomServiceClient(lkHttp, lkKey, lkSecret);

let failures = 0;
function check(label: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failures++;
}
const rnd = (): string => randomBytes(4).toString('hex');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function register(username: string, inviteCode: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password: 'probe-password-1234', displayName: username, inviteCode }),
  });
  if (res.status !== 201) throw new Error(`register ${username}: ${res.status} ${await res.text()}`);
  const den = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]!).find((c) => c.startsWith('den_session='));
  if (!den) throw new Error(`no session cookie for ${username}`);
  return den;
}

/** ⚠️ `any` body, deliberately — a probe reads many response shapes (same
 *  justification as probe-typing.ts). Nothing here ships to a client. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function callAs(cookie: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = { cookie };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

interface Client {
  socket: Socket;
  frames: WsEnvelope[];
}
function connect(cookie: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = ioClient(base, { transports: ['websocket'], extraHeaders: { cookie } });
    const frames: WsEnvelope[] = [];
    socket.on('ws', (f: WsEnvelope) => frames.push(f));
    socket.on('connect', () => resolve({ socket, frames }));
    socket.on('connect_error', reject);
    setTimeout(() => reject(new Error('socket connect timeout')), 8000);
  });
}
const callFrames = (c: Client, callId: string): CallInfo[] =>
  c.frames
    .filter((f) => f.type === WsType.CallStateUpdated)
    .map((f) => (f.payload as { call: CallInfo }).call)
    .filter((x) => x.id === callId);
const lastCall = (c: Client, callId: string): CallInfo | undefined => callFrames(c, callId).at(-1);

/** A webhook signed exactly as LiveKit signs them: a JWT (API key/secret)
 *  whose `sha256` claim is the base64 SHA-256 of the raw body. */
async function webhook(event: string, callId: string, identity: string | null, signWith = lkSecret): Promise<number> {
  const body = JSON.stringify({
    event,
    id: `EV_${rnd()}`,
    createdAt: Math.floor(Date.now() / 1000).toString(),
    room: { name: callRoomName(callId) },
    ...(identity ? { participant: { identity } } : {}),
  });
  const at = new AccessToken(lkKey, signWith);
  at.sha256 = createHash('sha256').update(body).digest('base64');
  const res = await fetch(`${base}/api/calls/livekit-webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/webhook+json', authorization: await at.toJwt() },
    body,
  });
  return res.status;
}

async function roomExists(callId: string): Promise<boolean> {
  const list = await rooms.listRooms([callRoomName(callId)]);
  return list.length > 0;
}

async function main(): Promise<void> {
  console.log(`\nProbing ${base} with LiveKit at ${lkHttp}\n`);
  const codes = (process.env.PROBE_INVITES ?? '').split(',').filter(Boolean);
  if (codes.length < 4) throw new Error('set PROBE_INVITES=<c1>,<c2>,<c3>,<c4>');

  const names = { a: `call-a-${rnd()}`, b: `call-b-${rnd()}`, c: `call-c-${rnd()}`, x: `call-x-${rnd()}` };
  const ck = {
    a: await register(names.a, codes[0]!),
    b: await register(names.b, codes[1]!),
    c: await register(names.c, codes[2]!),
    x: await register(names.x, codes[3]!),
  };
  const me = {
    a: (await callAs(ck.a, '/api/me')).body,
    b: (await callAs(ck.b, '/api/me')).body,
    c: (await callAs(ck.c, '/api/me')).body,
    x: (await callAs(ck.x, '/api/me')).body,
  };
  for (const [p, q] of [['a', 'b'], ['a', 'c'], ['b', 'c']] as const) {
    await callAs(ck[p], '/api/friends/requests', { username: names[q] });
    await callAs(ck[q], '/api/friends/requests', { username: names[p] });
  }
  const dm = (await callAs(ck.a, '/api/chats', { memberIds: [me.b.id] })).body.id as string;
  const group = (await callAs(ck.a, '/api/chats', { memberIds: [me.b.id, me.c.id], name: 'probe group' })).body.id as string;
  const sock = { a: await connect(ck.a), b: await connect(ck.b), c: await connect(ck.c), x: await connect(ck.x) };
  await sleep(300);

  console.log('1. capability + authorization');
  check('/me reports callsEnabled', me.a.callsEnabled === true);
  const denied = await callAs(ck.x, `/api/chats/${dm}/call`, { video: false });
  check('a non-member cannot start/join a call in a chat (403)', denied.status === 403, `${denied.status}`);

  console.log('\n2. start a video call in the DM');
  const start = await callAs(ck.a, `/api/chats/${dm}/call`, { video: true });
  check('start → 200 with a ringing call', start.status === 200 && start.body.call.status === 'ringing', `${start.status}`);
  const call = start.body.call as CallInfo;
  check('the call is marked as video', call.video === true);
  check('the URL handed to the browser is the LiveKit URL', start.body.url === lkUrl, start.body.url);
  const validate = await fetch(`${lkHttp}/rtc/validate?access_token=${encodeURIComponent(start.body.token)}`);
  check('LiveKit itself accepts the minted token', validate.status === 200, `${validate.status}`);
  check('the room exists on LiveKit', await roomExists(call.id));
  await sleep(300);
  const msgNew = sock.b.frames.find((f) => f.type === WsType.MessageNew && (f.payload as { message: { id: string } }).message.id === call.messageId);
  check('B received the call message (message.new, kind system, call attached)', !!msgNew && (msgNew.payload as { message: { kind: string; call?: CallInfo } }).message.call?.id === call.id);
  check('B received call.state.updated', callFrames(sock.b, call.id).length > 0);
  check('the outsider received nothing about it', callFrames(sock.x, call.id).length === 0 && !sock.x.frames.some((f) => f.type === WsType.MessageNew));
  const bActive = await callAs(ck.b, '/api/calls/active');
  check('B sees it in /calls/active', bActive.body.calls.some((c: CallInfo) => c.id === call.id));
  const xActive = await callAs(ck.x, '/api/calls/active');
  check('the outsider sees no calls in /calls/active', xActive.body.calls.length === 0);

  console.log('\n3. join + webhooks');
  const bJoin = await callAs(ck.b, `/api/chats/${dm}/call`, { video: false });
  check('B joining gets the SAME call and its own token', bJoin.body.call.id === call.id && bJoin.body.token !== start.body.token);
  check('a forged webhook is refused (401)', (await webhook('participant_joined', call.id, me.b.id, 'wrong-secret-wrong-secret-wrong-secret')) === 401);
  check('signed participant_joined (A) accepted', (await webhook('participant_joined', call.id, me.a.id)) === 204);
  check('signed participant_joined (B) accepted', (await webhook('participant_joined', call.id, me.b.id)) === 204);
  await sleep(300);
  const active = lastCall(sock.b, call.id);
  check('the call is now active with both participants', active?.status === 'active' && active.participants.length === 2, JSON.stringify(active?.participants));
  check('answeredAt is set', !!active?.answeredAt);

  console.log('\n4. clients cannot write call state');
  sock.x.socket.emit('ws', makeEnvelope(WsType.CallStateUpdated, { call: { ...call, status: 'ended' } }));
  sock.b.socket.emit('ws', makeEnvelope(WsType.CallStateUpdated, { call: { ...call, status: 'ended' } }));
  await sleep(300);
  const stillOpen = await callAs(ck.a, '/api/calls/active');
  check('inbound call.* frames are ignored (call still open)', stillOpen.body.calls.some((c: CallInfo) => c.id === call.id));
  check('decline/leave by a non-member → 403', (await callAs(ck.x, `/api/calls/${call.id}/leave`, {})).status === 403);

  console.log('\n5. the other person hangs up → completed (phone semantics)');
  await sleep(1100); // a non-zero duration
  await webhook('participant_left', call.id, me.a.id);
  await sleep(500);
  const ended = lastCall(sock.b, call.id);
  check('ended as completed', ended?.status === 'ended' && ended.endReason === 'completed', `${ended?.status}/${ended?.endReason}`);
  check('the LiveKit room was deleted', !(await roomExists(call.id)));
  const page = await callAs(ck.b, `/api/chats/${dm}/messages?limit=5`);
  const callMsg = page.body.messages.find((m: { id: string }) => m.id === call.messageId);
  check('the timeline message now reads as a finished call with a duration', /^📹 Video call · \d+:\d{2}$/.test(callMsg?.body ?? ''), callMsg?.body);
  check('…and carries the ended snapshot', callMsg?.call?.status === 'ended');

  console.log('\n6. group: one decline keeps ringing, all declines end it');
  const g = (await callAs(ck.a, `/api/chats/${group}/call`, {})).body.call as CallInfo;
  const d1 = await callAs(ck.b, `/api/calls/${g.id}/decline`, {});
  check('after B declines: still ringing', d1.body.call.status === 'ringing' && d1.body.call.declined.includes(me.b.id));
  const d2 = await callAs(ck.c, `/api/calls/${g.id}/decline`, {});
  check('after C declines too: ended as declined', d2.body.call.status === 'ended' && d2.body.call.endReason === 'declined');

  console.log('\n7. the caller hangs up before an answer → missed');
  const m = (await callAs(ck.a, `/api/chats/${dm}/call`, {})).body.call as CallInfo;
  await webhook('participant_joined', m.id, me.a.id);
  const left = await callAs(ck.a, `/api/calls/${m.id}/leave`, {});
  check('ended as missed', left.body.call.status === 'ended' && left.body.call.endReason === 'missed', `${left.body.call.endReason}`);

  console.log(`\n8. ring timeout (${CallLimits.ringTimeoutMs / 1000}s) ends an unanswered call — waiting…`);
  const t = (await callAs(ck.b, `/api/chats/${group}/call`, { video: false })).body.call as CallInfo;
  await webhook('participant_joined', t.id, me.b.id);
  await sleep(CallLimits.ringTimeoutMs + 3000);
  const timedOut = lastCall(sock.a, t.id);
  check('ended as missed by the server on its own', timedOut?.status === 'ended' && timedOut.endReason === 'missed', `${timedOut?.status}/${timedOut?.endReason}`);
  check('its room was deleted', !(await roomExists(t.id)));

  for (const s of Object.values(sock)) s.socket.disconnect();
  console.log(`\n${failures === 0 ? '✓ all checks passed' : `✗ ${failures} check(s) failed`}\n`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
