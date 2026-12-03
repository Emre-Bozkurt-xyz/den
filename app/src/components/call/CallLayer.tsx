/**
 * Everything on screen about calls, mounted once above the whole app
 * (docs/CALLS.md §6) and lazily loaded with the call engine. Owns:
 *  - the incoming ring (from `['calls','active']` + `shouldRing`),
 *  - the ringtone / ringback,
 *  - the full call screen ⇄ minimized bar,
 *  - wiring server snapshots into the controller.
 */
import { useEffect, useMemo, useState } from 'react';
import { CallLimits, type ChatSummary, type MeResponse } from '@den/shared';
import { X } from 'lucide-react';
import { onCallUpdate, shouldRing } from '../../lib/calls';
import { chatDisplayName } from '../../lib/chats';
import { useCall } from '../../lib/call/CallProvider';
import { callController, useCallSnapshot } from '../../lib/call/controller';
import { installAudioUnlock, startRingback, startRingtone } from '../../lib/call/sounds';
import { useChats } from '../../hooks/useChats';
import { useBackHandler } from '../../lib/backStack';
import { onShellMessage, postToShell, shell } from '../../lib/native/bridge';
import { CallPip, CallScreen, useNow } from './CallScreen';
import { CallMiniBar } from './CallMiniBar';
import { IncomingCall } from './IncomingCall';

/** Call layers mounted right now — see the unmount hangup below. */
let mountedLayers = 0;

export default function CallLayer({ me }: { me: MeResponse }) {
  const snap = useCallSnapshot();
  const { activeCalls, putCall, setSession } = useCall();
  const { data: chatsData } = useChats();
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [pip, setPip] = useState(false);
  const now = useNow(2000);

  useEffect(() => installAudioUnlock(), []);
  // The controller outlives React; this layer unmounting means signed out
  // (or calls switched off) — never leave a media connection running then.
  // Deferred and counted: React StrictMode (dev) mounts, unmounts and remounts
  // at once, and an immediate hangup there cancelled a join already in flight
  // when the call button won the race with this lazy layer.
  useEffect(() => {
    mountedLayers++;
    return () => {
      mountedLayers--;
      window.setTimeout(() => {
        if (mountedLayers === 0) void callController.hangup();
      }, 0);
    };
  }, []);
  useEffect(() => callController.configure({ onCallInfo: putCall }), [putCall]);
  useEffect(() => onCallUpdate((call) => callController.applyServerCall(call)), []);

  // Mirror the session for screens outside this layer (ChatView's header).
  const sessionChatId = snap.call?.chatId ?? snap.chatId;
  useEffect(() => {
    setSession(snap.phase === 'idle' || !sessionChatId ? null : { chatId: sessionChatId, callId: snap.call?.id ?? null, phase: snap.phase });
  }, [snap.phase, sessionChatId, snap.call?.id, setSession]);

  const chatOf = (chatId: string | null | undefined): ChatSummary | null =>
    (chatId && chatsData?.chats.find((c) => c.id === chatId)) || null;

  const incoming = useMemo(
    () =>
      activeCalls.find(
        (c) => c.id !== snap.call?.id && !dismissed.has(c.id) && shouldRing(c, me.id, now, CallLimits.ringTimeoutMs),
      ) ?? null,
    [activeCalls, snap.call?.id, dismissed, me.id, now],
  );

  // Ring only when not already in a call — in a call, the banner alone is
  // enough (and a ringtone over a conversation is hostile).
  const ringing = !!incoming && snap.phase === 'idle';
  useEffect(() => (ringing ? startRingtone() : undefined), [ringing]);

  const ringback = snap.phase === 'connected' && snap.call?.status === 'ringing' && snap.call.startedBy === me.id;
  useEffect(() => (ringback ? startRingback() : undefined), [ringback]);

  const inCall = snap.phase !== 'idle';
  useBackHandler(inCall && !snap.minimized, () => callController.setMinimized(true));

  const callChat = chatOf(sessionChatId);
  const title = callChat ? chatDisplayName(callChat, me.id) : 'Call';

  // Native shell (docs/NATIVE_APPS.md §4.2): while a call is live, the Android
  // app holds a foreground service so leaving the app doesn't kill the call.
  const nativeVideo = snap.cameraEnabled || snap.screenSharing;
  const nativeCallId = snap.call?.id ?? null;
  useEffect(() => {
    if (!shell) return;
    if (!inCall || !sessionChatId) {
      postToShell({ type: 'call.ended' });
      return;
    }
    postToShell({ type: 'call.active', callId: nativeCallId, chatId: sessionChatId, video: nativeVideo, title });
  }, [inCall, sessionChatId, nativeCallId, nativeVideo, title]);
  useEffect(
    () =>
      onShellMessage((msg) => {
        if (msg.type === 'call.hangup') void callController.hangup();
        else if (msg.type === 'pip') setPip(msg.active);
      }),
    [],
  );

  const dismiss = (id: string) => setDismissed((s) => new Set(s).add(id));

  return (
    <>
      {inCall && pip && <CallPip snap={snap} chat={callChat} me={me} />}
      {inCall && !pip && (snap.minimized ? <CallMiniBar snap={snap} me={me} title={title} /> : <CallScreen snap={snap} chat={callChat} me={me} title={title} />)}

      {incoming && (
        <IncomingCall
          call={incoming}
          chat={chatOf(incoming.chatId)}
          me={me}
          onAnswer={(video) => {
            dismiss(incoming.id);
            void callController.join(incoming.chatId, video);
          }}
          onDecline={() => {
            dismiss(incoming.id);
            void callController.decline(incoming);
          }}
          onDismiss={() => dismiss(incoming.id)}
        />
      )}

      {snap.error && (
        <div
          className="fixed inset-x-0 flex justify-center px-3"
          style={{ zIndex: 140, bottom: 'calc(env(safe-area-inset-bottom) + 1rem)' }}
          role="alert"
        >
          <div className="flex max-w-md items-start gap-2 rounded-md bg-neutral-900 px-4 py-3 text-sm text-white shadow-strong">
            <span className="flex-1">{snap.error}</span>
            <button type="button" onClick={() => callController.clearError()} aria-label="Dismiss" className="shrink-0 opacity-80 hover:opacity-100">
              <X size={16} />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
