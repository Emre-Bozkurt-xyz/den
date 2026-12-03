/**
 * Calls REST surface (docs/CALLS.md §3). Every chat-scoped route asserts
 * membership (hard invariant 1) — start/join on the path's chat, decline/leave
 * on the call's chat inside the service. The webhook is the one unauthenticated
 * route: it is authenticated by LiveKit's signature over the raw body instead.
 */
import type { FastifyInstance } from 'fastify';
import {
  callIdFromRoomName,
  type ActiveCallsResponse,
  type CallResponse,
  type JoinCallResponse,
  type StartCallRequest,
} from '@den/shared';
import { requireAuth, sessionRateKey } from '../auth/session.js';
import { assertMember } from '../chat/membership.js';
import { callsEnabled } from '../env.js';
import { unauthorized, unavailable, validation } from '../errors.js';
import { receiveWebhook } from '../calls/livekit.js';
import {
  activeCallsForUser,
  applyWebhook,
  declineCall,
  leaveCall,
  startOrJoinCall,
} from '../calls/service.js';

function parseId(raw: string): bigint {
  if (!/^\d{1,19}$/.test(raw)) throw validation('invalid id');
  return BigInt(raw);
}

function requireCalls(): void {
  if (!callsEnabled) throw unavailable('Calls are not configured on this server');
}

export async function callRoutes(app: FastifyInstance): Promise<void> {
  app.get('/calls/active', { preHandler: requireAuth }, async (req) => {
    if (!callsEnabled) return { calls: [] } satisfies ActiveCallsResponse;
    const res: ActiveCallsResponse = { calls: await activeCallsForUser(req.user!.id) };
    return res;
  });

  app.post<{ Params: { id: string }; Body: StartCallRequest }>(
    '/chats/:id/call',
    {
      preHandler: requireAuth,
      // A start rings every other member's phone, so it gets its own budget,
      // per SESSION (never per IP — the circle shares one address behind the
      // proxy chain). Generous for real use: rejoining after a drop, switching
      // devices. Stops a member (or a stolen session) ringing everyone on loop.
      config: { rateLimit: { max: 12, timeWindow: '1 minute', keyGenerator: (r) => sessionRateKey(r) ?? 'no-session' } },
    },
    async (req) => {
      requireCalls();
      const chatId = parseId(req.params.id);
      await assertMember(req.user!.id, chatId);
      const res: JoinCallResponse = await startOrJoinCall(app.io, req.user!, chatId, req.body?.video === true);
      return res;
    },
  );

  app.post<{ Params: { id: string } }>('/calls/:id/decline', { preHandler: requireAuth }, async (req) => {
    requireCalls();
    const res: CallResponse = { call: await declineCall(app.io, req.user!.id, parseId(req.params.id)) };
    return res;
  });

  app.post<{ Params: { id: string } }>('/calls/:id/leave', { preHandler: requireAuth }, async (req) => {
    requireCalls();
    const res: CallResponse = { call: await leaveCall(app.io, req.user!.id, parseId(req.params.id)) };
    return res;
  });

  // ── LiveKit webhook ───────────────────────────────────────────────────────
  // Own encapsulated scope: the signature covers the RAW body, so this route
  // must see the string LiveKit sent, never Fastify's re-serialized parse.
  // LiveKit sends `application/webhook+json`; plain JSON is accepted too in
  // case a proxy rewrites it.
  await app.register(async (hook) => {
    hook.removeContentTypeParser('application/json');
    hook.addContentTypeParser(['application/json', 'application/webhook+json'], { parseAs: 'string' }, (_req, body, done) =>
      done(null, body),
    );

    hook.post('/calls/livekit-webhook', async (req, reply) => {
      if (!callsEnabled) return reply.status(204).send();
      const raw = typeof req.body === 'string' ? req.body : '';
      let event;
      try {
        event = await receiveWebhook(raw, req.headers.authorization);
      } catch {
        throw unauthorized('Invalid webhook signature');
      }
      const roomName = event.room?.name ?? null;
      const callId = roomName ? callIdFromRoomName(roomName) : null;
      if (callId) {
        await applyWebhook(
          app.io,
          { event: event.event, roomName, identity: event.participant?.identity ?? null },
          BigInt(callId),
        );
      }
      return reply.status(204).send();
    });
  });
}
