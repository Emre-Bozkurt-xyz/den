/**
 * Pure tests for the client side of calls (docs/CALLS.md): who rings, how the
 * open-calls cache is patched, how stored settings are sanitized, and that a
 * call message never merges into a sender's run.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CallLimits, callSummaryText, formatCallDuration, callIdFromRoomName, callRoomName, type CallInfo, type Message } from '@den/shared';
import { shouldRing, upsertActiveCall } from './calls';
import { parseCallSettings } from './call/settings';
import { groupMessages } from './messageGroups';
import { chooseVideoFit } from './call/fit';

const NOW = Date.parse('2026-12-03T12:00:00Z');

function call(over: Partial<CallInfo> = {}): CallInfo {
  return {
    id: '1',
    chatId: '10',
    messageId: '100',
    startedBy: 'a',
    video: false,
    status: 'ringing',
    endReason: null,
    startedAt: new Date(NOW - 5_000).toISOString(),
    answeredAt: null,
    endedAt: null,
    participants: ['a'],
    declined: [],
    ...over,
  };
}

describe('shouldRing', () => {
  const ring = (c: CallInfo, me = 'b') => shouldRing(c, me, NOW, CallLimits.ringTimeoutMs);
  test('rings another member for a fresh call', () => assert.equal(ring(call()), true));
  test('never rings the starter', () => assert.equal(ring(call(), 'a'), false));
  test('stops once I am in it', () => assert.equal(ring(call({ participants: ['a', 'b'] })), false));
  test('stops once I declined', () => assert.equal(ring(call({ declined: ['b'] })), false));
  test('never rings an ended call', () => assert.equal(ring(call({ status: 'ended' })), false));
  test('a stale call shows a banner, not a ring', () =>
    assert.equal(ring(call({ startedAt: new Date(NOW - CallLimits.ringTimeoutMs - 1).toISOString() })), false));
  test('an active (answered) group call still rings members who are not in it', () =>
    assert.equal(ring(call({ status: 'active', participants: ['a', 'c'] })), true));
});

describe('upsertActiveCall', () => {
  test('inserts, replaces, and drops on end', () => {
    let list = upsertActiveCall(undefined, call());
    assert.equal(list.length, 1);
    list = upsertActiveCall(list, call({ participants: ['a', 'b'], status: 'active' }));
    assert.equal(list.length, 1);
    assert.equal(list[0]!.status, 'active');
    list = upsertActiveCall(list, call({ status: 'ended', endReason: 'completed' }));
    assert.equal(list.length, 0);
  });
  test('a new call in the same chat replaces the old one', () => {
    const list = upsertActiveCall([call({ id: '1' })], call({ id: '2' }));
    assert.deepEqual(list.map((c) => c.id), ['2']);
  });
});

describe('shared call helpers', () => {
  test('room names round-trip and reject foreign rooms', () => {
    assert.equal(callIdFromRoomName(callRoomName(42n)), '42');
    assert.equal(callIdFromRoomName('other-room'), null);
    assert.equal(callIdFromRoomName('den-call-1; drop'), null);
  });
  test('summaries', () => {
    assert.equal(callSummaryText(call()), '📞 Voice call');
    assert.equal(callSummaryText(call({ status: 'ended', endReason: 'missed', video: true })), '📹 Missed video call');
    assert.equal(
      callSummaryText(
        call({ status: 'ended', endReason: 'completed', answeredAt: '2026-12-03T12:00:00Z', endedAt: '2026-12-03T12:12:04Z' }),
      ),
      '📞 Voice call · 12:04',
    );
    assert.equal(formatCallDuration(3729), '1:02:09');
  });
});

describe('parseCallSettings', () => {
  test('garbage falls back to defaults', () => {
    const s = parseCallSettings('{not json');
    assert.ok(['high', 'max'].includes(s.noiseMode));
    assert.equal(s.voiceIsolation, true);
    assert.equal(s.gateThresholdDb, -50);
  });
  test('whitelists keys and clamps values', () => {
    const s = parseCallSettings(JSON.stringify({ noiseMode: 'turbo', voiceIsolation: 'yes', gateThresholdDb: 999, pushToTalk: true, evil: 1 }));
    assert.notEqual(s.noiseMode, 'turbo');
    assert.equal(s.voiceIsolation, true);
    assert.equal(s.gateThresholdDb, -20);
    assert.equal(s.pushToTalk, true);
    assert.equal('evil' in s, false);
  });
  test('keeps valid stored values', () => {
    const s = parseCallSettings(JSON.stringify({ noiseMode: 'off', echoCancellation: false, voiceIsolation: false, audioInputId: 'mic-1' }));
    assert.equal(s.noiseMode, 'off');
    assert.equal(s.echoCancellation, false);
    assert.equal(s.voiceIsolation, false);
    assert.equal(s.audioInputId, 'mic-1');
  });
});

describe('groupMessages with call messages', () => {
  const msg = (id: string, sender: string, kind: Message['kind'] = 'text'): Message => ({
    id,
    chatId: '10',
    senderId: sender,
    kind,
    body: kind === 'system' ? '📞 Voice call' : 'hi',
    createdAt: new Date(NOW + Number(id) * 1000).toISOString(),
    media: [],
    embed: null,
    replyTo: null,
    reactions: [],
    editedAt: null,
  });
  test('a call is its own run and splits the sender run around it', () => {
    const runs = groupMessages([msg('1', 'a'), msg('2', 'a', 'system'), msg('3', 'a')], { stack: true });
    assert.equal(runs.length, 3);
    assert.equal(runs[1]!.system, true);
    assert.equal(runs[0]!.system, undefined);
  });
});

describe('chooseVideoFit', () => {
  test('portrait phone video in a landscape desktop tile is contained, not magnified', () => {
    assert.equal(chooseVideoFit(720, 1280, 1600, 900), 'contain');
  });
  test('landscape webcam on an upright phone still fills (only the sides are cropped)', () => {
    assert.equal(chooseVideoFit(1280, 720, 390, 760), 'cover');
  });
  test('same shape covers', () => {
    assert.equal(chooseVideoFit(1280, 720, 1600, 900), 'cover');
  });
  test('a small vertical crop is still cover; past a quarter it contains', () => {
    // 4:3 frame in a 16:10 tile: cover trims ~17% of the height.
    assert.equal(chooseVideoFit(640, 480, 1600, 1000), 'cover');
    // 4:3 frame in a 16:9 tile: ~25% — the boundary is inclusive.
    assert.equal(chooseVideoFit(1200, 900, 1600, 900), 'cover');
    // 1:1 frame in a 16:9 tile: ~44% — contain.
    assert.equal(chooseVideoFit(720, 720, 1600, 900), 'contain');
  });
  test('unknown sizes keep the old cover behaviour', () => {
    assert.equal(chooseVideoFit(0, 0, 1600, 900), 'cover');
    assert.equal(chooseVideoFit(720, 1280, 0, 0), 'cover');
  });
});
