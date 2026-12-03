/**
 * The bridge to Den's native app shells (docs/NATIVE_APPS.md §2–3). On the
 * plain web, `shell` is null and every call here is a no-op.
 *
 * Android: the shell injects `window.denNative` with
 * `WebViewCompat.addWebMessageListener`, allowed for the Den origin only. It
 * has `postMessage(string)` and delivers the shell's messages as `message`
 * events. Messages are JSON strings in both directions.
 *
 * This is an in-process channel between the page and its own app shell, not a
 * network channel, so it is not a second WS envelope (invariant 4). The shell
 * exposes named actions only (§3); nothing here reaches the filesystem or
 * other origins.
 */

/** Page → shell. */
export type WebToShell =
  | { type: 'call.active'; callId: string | null; chatId: string; video: boolean; title: string }
  | { type: 'call.ended' };

/** Shell → page. */
export type ShellToWeb =
  | { type: 'call.hangup' }
  | { type: 'pip'; active: boolean };

interface AndroidPort {
  postMessage(message: string): void;
  addEventListener?(type: 'message', listener: (ev: MessageEvent) => void): void;
  removeEventListener?(type: 'message', listener: (ev: MessageEvent) => void): void;
  onmessage?: ((ev: MessageEvent) => void) | null;
}

function androidPort(): AndroidPort | null {
  if (typeof window === 'undefined') return null;
  const port = (window as Window & { denNative?: AndroidPort }).denNative;
  return port && typeof port.postMessage === 'function' ? port : null;
}

/** Which native shell the page runs in, if any. */
export const shell: 'android' | null = androidPort() ? 'android' : null;

export function postToShell(msg: WebToShell): void {
  androidPort()?.postMessage(JSON.stringify(msg));
}

function parse(data: unknown): ShellToWeb | null {
  if (typeof data !== 'string') return null;
  try {
    const v = JSON.parse(data) as { type?: unknown };
    return typeof v?.type === 'string' ? (v as ShellToWeb) : null;
  } catch {
    return null;
  }
}

const handlers = new Set<(msg: ShellToWeb) => void>();
let listening = false;

function listen(): void {
  const port = androidPort();
  if (!port || listening) return;
  listening = true;
  const onMessage = (ev: MessageEvent) => {
    const msg = parse(ev.data);
    if (msg) for (const h of handlers) h(msg);
  };
  if (port.addEventListener) port.addEventListener('message', onMessage);
  else port.onmessage = onMessage;
}

/** Subscribe to the shell's messages. Returns the unsubscribe. */
export function onShellMessage(handler: (msg: ShellToWeb) => void): () => void {
  handlers.add(handler);
  listen();
  return () => handlers.delete(handler);
}
