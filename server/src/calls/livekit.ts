/**
 * LiveKit adapter (docs/CALLS.md §1–2) — the ONLY module that talks to the SFU.
 *
 * Everything the call service needs from LiveKit goes through `MediaBackend`,
 * so the service is testable with an in-memory fake (`setMediaBackend`) and
 * nothing else in the codebase knows LiveKit's wire format.
 *
 * Trust boundaries:
 *  - Tokens are minted here and nowhere else, always room-scoped, publish +
 *    subscribe only — no room admin, no recording, no data-channel grant
 *    (nothing in Den uses it, so nothing gets it).
 *  - Webhooks are verified against the API secret (a JWT carrying the body's
 *    sha256) before anything reads them.
 */
import { AccessToken, RoomServiceClient, WebhookReceiver, type WebhookEvent } from 'livekit-server-sdk';
import { CallLimits, callRoomName } from '@den/shared';
import { env, callsEnabled } from '../env.js';
import { unavailable } from '../errors.js';

export interface MediaBackend {
  /** Create the call's room (idempotent — LiveKit returns an existing one). */
  ensureRoom(callId: bigint): Promise<void>;
  /** Identities currently in the room, or null if the room does not exist. */
  listIdentities(callId: bigint): Promise<Set<string> | null>;
  removeParticipant(callId: bigint, identity: string): Promise<void>;
  deleteRoom(callId: bigint): Promise<void>;
  mintToken(callId: bigint, userId: bigint, displayName: string): Promise<string>;
}

/** Signaling URL handed to browsers. */
export function livekitClientUrl(): string {
  if (!env.livekitUrl) throw unavailable('Calls are not configured on this server');
  return env.livekitUrl;
}

/** Server-side RoomService base: LIVEKIT_API_URL, else LIVEKIT_URL ws→http. */
function apiHost(): string {
  const raw = env.livekitApiUrl ?? env.livekitUrl ?? '';
  return raw.replace(/^ws(s?):\/\//, 'http$1://');
}

/** LiveKit's twirp errors carry a `code`/`status`; a missing room is the one
 *  failure the service treats as data ("nobody is there"), not an error. */
function isNotFound(err: unknown): boolean {
  const e = err as { status?: number; code?: string; message?: string } | null;
  return e?.status === 404 || e?.code === 'not_found' || /not.?found|does not exist/i.test(e?.message ?? '');
}

class LiveKitBackend implements MediaBackend {
  private readonly rooms: RoomServiceClient;
  constructor(
    private readonly key: string,
    private readonly secret: string,
  ) {
    this.rooms = new RoomServiceClient(apiHost(), key, secret);
  }

  async ensureRoom(callId: bigint): Promise<void> {
    await this.rooms.createRoom({
      name: callRoomName(callId),
      // The VPS config sets the same defaults; stated per room so a config
      // drift there can't silently change call behaviour.
      emptyTimeout: 60,
      departureTimeout: 20,
      maxParticipants: CallLimits.maxParticipants,
    });
  }

  async listIdentities(callId: bigint): Promise<Set<string> | null> {
    try {
      const ps = await this.rooms.listParticipants(callRoomName(callId));
      return new Set(ps.map((p) => p.identity));
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async removeParticipant(callId: bigint, identity: string): Promise<void> {
    try {
      await this.rooms.removeParticipant(callRoomName(callId), identity);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async deleteRoom(callId: bigint): Promise<void> {
    try {
      await this.rooms.deleteRoom(callRoomName(callId));
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async mintToken(callId: bigint, userId: bigint, displayName: string): Promise<string> {
    const at = new AccessToken(this.key, this.secret, {
      identity: userId.toString(),
      name: displayName,
      // Only gates the initial connect; LiveKit refreshes the token itself for
      // the life of the session.
      ttl: '10m',
    });
    at.addGrant({
      room: callRoomName(callId),
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canUpdateOwnMetadata: false,
    });
    return at.toJwt();
  }
}

let backend: MediaBackend | null = null;

/** The configured backend; throws a 503 AppError when calls are off. */
export function mediaBackend(): MediaBackend {
  if (backend) return backend;
  if (!callsEnabled || !env.livekitApiKey || !env.livekitApiSecret) {
    throw unavailable('Calls are not configured on this server');
  }
  backend = new LiveKitBackend(env.livekitApiKey, env.livekitApiSecret);
  return backend;
}

/** Tests only: swap in a fake SFU. */
export function setMediaBackend(b: MediaBackend | null): void {
  backend = b;
}

let receiver: WebhookReceiver | null = null;

/** Verify + parse a LiveKit webhook. Throws on a bad signature. */
export async function receiveWebhook(rawBody: string, authHeader: string | undefined): Promise<WebhookEvent> {
  if (!env.livekitApiKey || !env.livekitApiSecret) throw unavailable('Calls are not configured on this server');
  receiver ??= new WebhookReceiver(env.livekitApiKey, env.livekitApiSecret);
  return receiver.receive(rawBody, authHeader);
}
