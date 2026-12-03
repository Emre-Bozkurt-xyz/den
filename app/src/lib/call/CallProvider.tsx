/**
 * Calls, app-level (docs/CALLS.md §6). Deliberately LIGHT: this file is in
 * the main bundle, so it holds only the open-calls query, the actions screens
 * need, and a lazy mount of the call layer. Everything that touches
 * livekit-client lives in the engine chunk (`./engine`, `CallLayer`), which is
 * prefetched at idle once the server says calls are enabled — by the time
 * anyone taps "call", it is already loaded.
 *
 * Mounted above both the mobile and desktop trees (App.tsx), so a call
 * survives navigation and the breakpoint flip.
 */
import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ActiveCallsResponse, CallInfo, MeResponse } from '@den/shared';
import { ACTIVE_CALLS_KEY, fetchActiveCalls, upsertActiveCall } from '../calls';

// A failed chunk load (offline, or a deploy swapped the hashed file) must
// surface, not vanish into an unhandled rejection.
const loadEngine = () =>
  import('./engine').catch((err: unknown) => {
    console.error('call engine failed to load', err);
    window.alert('Calls could not load. Check your connection and try again.');
    throw err;
  });
const CallLayer = lazy(() => import('../../components/call/CallLayer'));

/** What screens outside the call layer need to know about the live session. */
export interface SessionSummary {
  chatId: string;
  callId: string | null;
  phase: 'connecting' | 'connected' | 'reconnecting';
}

interface CallCtx {
  enabled: boolean;
  activeCalls: CallInfo[];
  session: SessionSummary | null;
  /** Start the chat's call, or join the one already open. */
  join: (chatId: string, video: boolean) => void;
  decline: (call: CallInfo) => void;
  /** Bring the full call screen back. */
  expand: () => void;
  /** @internal — the call layer mirrors its session here. */
  setSession: (s: SessionSummary | null) => void;
  /** @internal — write a fresh server snapshot into the open-calls cache. */
  putCall: (call: CallInfo) => void;
}

const Ctx = createContext<CallCtx | null>(null);

export function useCall(): CallCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error('useCall outside CallProvider');
  return v;
}

export function CallProvider({ me, children }: { me: MeResponse; children: ReactNode }) {
  const qc = useQueryClient();
  const enabled = me.callsEnabled;
  const [session, setSession] = useState<SessionSummary | null>(null);

  const { data } = useQuery({
    queryKey: ACTIVE_CALLS_KEY,
    queryFn: fetchActiveCalls,
    enabled,
    // `call.state.updated` keeps this current; the realtime layer's resync
    // invalidates it on reconnect/resume like every other WS-patched query.
    staleTime: 60_000,
  });

  // Prefetch the engine chunk while the device is idle.
  useEffect(() => {
    if (!enabled) return;
    const w = window as Window & { requestIdleCallback?: (cb: () => void) => number; cancelIdleCallback?: (id: number) => void };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(() => void import('./engine').catch(() => undefined));
      return () => w.cancelIdleCallback?.(id);
    }
    const t = window.setTimeout(() => void import('./engine').catch(() => undefined), 2500);
    return () => window.clearTimeout(t);
  }, [enabled]);

  const value = useMemo<CallCtx>(
    () => ({
      enabled,
      activeCalls: data?.calls ?? [],
      session,
      join: (chatId, video) => {
        loadEngine().then((m) => m.callController.join(chatId, video), () => undefined);
      },
      decline: (call) => {
        loadEngine().then((m) => m.callController.decline(call), () => undefined);
      },
      expand: () => {
        loadEngine().then((m) => m.callController.setMinimized(false), () => undefined);
      },
      setSession,
      putCall: (call) =>
        qc.setQueryData<ActiveCallsResponse>(ACTIVE_CALLS_KEY, (old) => ({ calls: upsertActiveCall(old?.calls, call) })),
    }),
    [enabled, data, session, qc],
  );

  return (
    <Ctx.Provider value={value}>
      {children}
      {enabled && (
        <Suspense fallback={null}>
          <CallLayer me={me} />
        </Suspense>
      )}
    </Ctx.Provider>
  );
}
