/**
 * Calls REST client + pure cache helpers (docs/CALLS.md §3).
 *
 * Call state is server truth: `['calls','active']` is fetched from
 * `/calls/active` and patched by `call.state.updated` frames (full snapshots,
 * replaced — never merged). The live media session itself lives in
 * `lib/call/CallProvider.tsx`.
 */
import type { ActiveCallsResponse, CallInfo, CallResponse, JoinCallResponse } from '@den/shared';
import { api } from './api';

export const ACTIVE_CALLS_KEY = ['calls', 'active'] as const;

export function fetchActiveCalls(): Promise<ActiveCallsResponse> {
  return api<ActiveCallsResponse>('/api/calls/active');
}

export function joinCall(chatId: string, video: boolean): Promise<JoinCallResponse> {
  return api<JoinCallResponse>(`/api/chats/${chatId}/call`, { method: 'POST', body: JSON.stringify({ video }) });
}

export function declineCall(callId: string): Promise<CallResponse> {
  return api<CallResponse>(`/api/calls/${callId}/decline`, { method: 'POST' });
}

export function leaveCall(callId: string): Promise<CallResponse> {
  return api<CallResponse>(`/api/calls/${callId}/leave`, { method: 'POST' });
}

/** Replace/insert an open call, drop an ended one. Pure. */
export function upsertActiveCall(list: CallInfo[] | undefined, call: CallInfo): CallInfo[] {
  const rest = (list ?? []).filter((c) => c.id !== call.id && c.chatId !== call.chatId);
  return call.status === 'ended' ? rest : [...rest, call];
}

/**
 * Should this device ring for `call`? Pure, so the rule is testable:
 * open and still ringing-or-active, not started by me, I'm not already in it,
 * I haven't declined it, and it started recently enough that the ring is not
 * stale (a cold start landing on a 2-minute-old group call shows the join
 * banner instead of ringing).
 */
export function shouldRing(call: CallInfo, meId: string, nowMs: number, ringTimeoutMs: number): boolean {
  if (call.status === 'ended') return false;
  if (call.startedBy === meId) return false;
  if (call.participants.includes(meId)) return false;
  if (call.declined.includes(meId)) return false;
  return nowMs - Date.parse(call.startedAt) < ringTimeoutMs;
}

// ─── frame bus ──────────────────────────────────────────────────────────────
// realtime.tsx hands every `call.state.updated` snapshot here; the lazily
// loaded call engine (lib/call/) listens. A bus rather than a direct import
// keeps livekit-client out of the main bundle — the engine chunk loads at
// idle, and nothing in the realtime layer needs to know whether it has.

const bus = new EventTarget();

export function emitCallUpdate(call: CallInfo): void {
  bus.dispatchEvent(new CustomEvent<CallInfo>('call', { detail: call }));
}

export function onCallUpdate(listener: (call: CallInfo) => void): () => void {
  const h = (e: Event) => listener((e as CustomEvent<CallInfo>).detail);
  bus.addEventListener('call', h);
  return () => bus.removeEventListener('call', h);
}
