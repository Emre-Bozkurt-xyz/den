/**
 * Chat/message business logic shared by the REST routes (chats.ts) and the WS
 * handler (ws.ts message.send). Keeps DB access in one place; callers own the
 * realtime side effects (WS fanout, push) since those differ per entry point.
 */
import { and, desc, eq, gt, gte, ilike, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import {
  ChatLimits,
  type ChatReceipt,
  type ChatSummary,
  type CreateChatRequest,
  type Message as MessageDto,
  type MessagesResponse,
  type SearchMessagesResponse,
} from '@den/shared';
import { db } from '../db/index.js';
import { chatMembers, chats, messages, users } from '../db/schema.js';
import { toChatSummary, toMessage, type ChatRow, type UserRow } from '../mappers.js';
import { forbidden, notFound, validation } from '../errors.js';
import { areFriends, pair } from './friends.js';
import { assertMember } from './membership.js';
import { addMemberToChatGroup } from '../embeds/vaultGroups.js';
import { mediaInfoForMessages } from '../media/service.js';
import { embedInfoForMessages } from '../embeds/service.js';
import { reactionsForMessages } from './reactions.js';
import { assertReplyTarget, replyPreviewFor, replyPreviewsForMessages } from './replies.js';
import { attachCalls } from '../calls/service.js';

async function usersByIds(ids: bigint[]): Promise<UserRow[]> {
  if (ids.length === 0) return [];
  return db
    .select({ id: users.id, username: users.username, displayName: users.displayName, avatarKey: users.avatarKey })
    .from(users)
    .where(inArray(users.id, ids));
}

async function memberIdsOf(chatId: bigint): Promise<bigint[]> {
  const rows = await db.select({ userId: chatMembers.userId }).from(chatMembers).where(eq(chatMembers.chatId, chatId));
  return rows.map((r) => r.userId);
}

// ─── visibility rule ────────────────────────────────────────────────────────
// A member-visible message is `deleted_at IS NULL AND pending_upload = false`.
// `pending_upload` (migration 018) is true for a media message from upload
// mint until its first item completes (media/service.ts); until then it has
// no bytes, so every READ path here (history, preview, unread, search,
// receipt/reply/reaction targets, edit) treats it exactly like a deleted row.
// The sender loses nothing: an in-progress album lives in ChatView's composer
// tray, never as a bubble in the message cache. Write paths that must still
// reach it — the sender's own soft-delete (`discardAlbum`), the upload flow
// itself — deliberately don't filter.

async function lastMessageOf(chatId: bigint): Promise<MessageDto | null> {
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.chatId, chatId), isNull(messages.deletedAt), eq(messages.pendingUpload, false)))
    .orderBy(desc(messages.id))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  // Single-row reads (media/embed + reply preview) are cheap here — a
  // chat-list preview is one row, not a page, so batching would be overkill.
  // Reactions stay [] for the preview (chat-list rows don't render reaction
  // chips).
  const [mediaMap, embedMap, replyTo] = await Promise.all([
    mediaInfoForMessages([row.id]),
    embedInfoForMessages([row.id]),
    replyPreviewFor(row.replyToMessageId),
  ]);
  const dto = toMessage(row, mediaMap.get(row.id.toString()) ?? [], replyTo, [], embedMap.get(row.id.toString()) ?? null);
  await attachCalls([dto]); // docs/CALLS.md — a call message previews its live state
  return dto;
}

async function unreadCountFor(chatId: bigint, viewerId: bigint, lastReadId: bigint | null): Promise<number> {
  const conditions = [
    eq(messages.chatId, chatId),
    isNull(messages.deletedAt),
    eq(messages.pendingUpload, false),
    ne(messages.senderId, viewerId),
  ];
  if (lastReadId !== null) conditions.push(gt(messages.id, lastReadId));
  const rows = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(messages)
    .where(and(...conditions));
  return rows[0]?.count ?? 0;
}

async function buildSummary(chat: ChatRow, viewerId: bigint, lastReadId: bigint | null): Promise<ChatSummary> {
  const memberIds = await memberIdsOf(chat.id);
  const [memberRows, last, unread] = await Promise.all([
    usersByIds(memberIds),
    lastMessageOf(chat.id),
    unreadCountFor(chat.id, viewerId, lastReadId),
  ]);
  return toChatSummary({ chat, members: memberRows, lastMessage: last, unreadCount: unread });
}

export async function listChatsForUser(userId: bigint): Promise<ChatSummary[]> {
  const memberships = await db
    .select({ chatId: chatMembers.chatId, lastRead: chatMembers.lastReadMessageId })
    .from(chatMembers)
    .where(eq(chatMembers.userId, userId));
  if (memberships.length === 0) return [];

  const chatRows = await db.select().from(chats).where(inArray(chats.id, memberships.map((m) => m.chatId)));
  const lastReadByChat = new Map(memberships.map((m) => [m.chatId.toString(), m.lastRead]));

  const summaries = await Promise.all(
    chatRows.map((c) => buildSummary(c, userId, lastReadByChat.get(c.id.toString()) ?? null)),
  );
  // Most recent activity first (last message, falling back to chat creation).
  summaries.sort((a, b) => (b.lastMessage?.createdAt ?? b.createdAt).localeCompare(a.lastMessage?.createdAt ?? a.createdAt));
  return summaries;
}

function parseUserId(raw: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    throw validation('invalid member id');
  }
}

export interface CreateChatResult {
  chat: ChatSummary;
  /** True when a new chat row was created (false = an existing DM was returned). */
  created: boolean;
  /** Members other than the creator — used by the route to fan out chat.created. */
  newMemberIds: bigint[];
}

/** Trigger 1 (docs/EMBEDS.md §6.3): "a user joins a Den chat." Fires for
 *  every member of a freshly-created chat (creator included). In practice
 *  this is almost always a no-op today — a brand-new chat has no Vault group
 *  yet (one is created lazily on first Stage use, and Den has no
 *  incremental "add member to an existing chat" feature to hook otherwise)
 *  — but it's wired here so the mirror is correct the moment either of
 *  those things changes, and it costs one cheap SELECT per member when
 *  there's nothing to do. Best-effort: never lets a Vault outage block chat
 *  creation (docs/EMBEDS.md §6.3: "joining a chat must still succeed if
 *  Vault is down; log and let the sweep fix it"). */
function syncNewChatMembersToVaultGroup(chatId: bigint, memberIds: bigint[]): void {
  void Promise.all(
    memberIds.map((userId) =>
      addMemberToChatGroup(chatId, userId).catch((err) => {
        console.error(
          `vaultGroups: join-sync failed chat=${chatId} user=${userId}:`,
          err instanceof Error ? err.message : err,
        );
      }),
    ),
  );
}

/** POST /chats. 1 memberId ⇒ DM (idempotent: returns the existing DM if one
 *  exists); 2+ ⇒ new group. Every memberId must be an accepted friend of the
 *  caller — friendship gates DMs and group adds (BACKBONE §2). */
export async function createChat(creatorId: bigint, body: CreateChatRequest): Promise<CreateChatResult> {
  const requested = Array.isArray(body.memberIds) ? body.memberIds.map(parseUserId) : [];
  const memberIds = Array.from(new Set(requested)).filter((id) => id !== creatorId);
  if (memberIds.length === 0) throw validation('at least one other member is required');
  if (memberIds.length > ChatLimits.maxGroupMembers) {
    throw validation(`groups are limited to ${ChatLimits.maxGroupMembers} members`);
  }

  for (const id of memberIds) {
    if (!(await areFriends(creatorId, id))) throw forbidden('you can only add friends to a chat');
  }

  if (memberIds.length === 1) {
    const otherId = memberIds[0]!;
    const [a, b] = pair(creatorId, otherId);
    const dmKey = `${a}:${b}`;

    const existingSummary = async (): Promise<CreateChatResult | null> => {
      const existing = await db.select().from(chats).where(eq(chats.dmKey, dmKey)).limit(1);
      const chat = existing[0];
      if (!chat) return null;
      const membership = await db
        .select({ lastRead: chatMembers.lastReadMessageId })
        .from(chatMembers)
        .where(and(eq(chatMembers.chatId, chat.id), eq(chatMembers.userId, creatorId)))
        .limit(1);
      return { chat: await buildSummary(chat, creatorId, membership[0]?.lastRead ?? null), created: false, newMemberIds: [] };
    };

    const found = await existingSummary();
    if (found) return found;

    // The check above is only the fast path. Two concurrent "message Bob"
    // taps (both of us at once, or one double-tap) can both miss it, and the
    // `dm_key` unique constraint then fails one insert — which used to surface
    // as a 500. `ON CONFLICT DO NOTHING` makes the loser wait for the winner's
    // commit and insert nothing; it then returns the winner's chat exactly as
    // the fast path would have. Targeted at `dm_key` so any other constraint
    // violation still throws rather than being silently swallowed.
    const chat = await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(chats)
        .values({ isGroup: false, dmKey, createdBy: creatorId })
        .onConflictDoNothing({ target: chats.dmKey })
        .returning();
      const created = inserted[0];
      if (!created) return null;
      await tx.insert(chatMembers).values([
        { chatId: created.id, userId: creatorId },
        { chatId: created.id, userId: otherId },
      ]);
      return created;
    });
    if (!chat) {
      const raced = await existingSummary();
      // Only reachable if the winning row vanished between its commit and this
      // read — chats are never hard-deleted, so treat it as the bug it'd be.
      if (!raced) throw new Error(`createChat: dm ${dmKey} conflicted but no row found`);
      return raced;
    }
    syncNewChatMembersToVaultGroup(chat.id, [creatorId, otherId]);
    return { chat: await buildSummary(chat, creatorId, null), created: true, newMemberIds: [otherId] };
  }

  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, ChatLimits.nameMax) : null;
  const chat = await db.transaction(async (tx) => {
    const inserted = await tx.insert(chats).values({ isGroup: true, name, createdBy: creatorId }).returning();
    const created = inserted[0]!;
    await tx.insert(chatMembers).values([
      { chatId: created.id, userId: creatorId, role: 'owner' },
      ...memberIds.map((id) => ({ chatId: created.id, userId: id })),
    ]);
    return created;
  });
  syncNewChatMembersToVaultGroup(chat.id, [creatorId, ...memberIds]);
  return { chat: await buildSummary(chat, creatorId, null), created: true, newMemberIds: memberIds };
}

/** GET /chats/:id/messages?before=&limit= — keyset pagination on id DESC.
 *  `viewerId` is needed to compute `reactions[].mine` per row. */
export async function getMessagesPage(
  chatId: bigint,
  before: bigint | null,
  limit: number,
  viewerId: bigint,
): Promise<MessagesResponse> {
  const conditions = [eq(messages.chatId, chatId), isNull(messages.deletedAt), eq(messages.pendingUpload, false)];
  if (before !== null) conditions.push(lt(messages.id, before));

  const rows = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.id))
    .limit(limit);

  const replyToIds = rows.map((r) => r.replyToMessageId).filter((id): id is bigint => id !== null);
  const [mediaMap, embedMap, replyMap, reactionsMap] = await Promise.all([
    mediaInfoForMessages(rows.map((r) => r.id)),
    embedInfoForMessages(rows.map((r) => r.id)),
    replyPreviewsForMessages(replyToIds),
    reactionsForMessages(rows.map((r) => r.id), viewerId),
  ]);

  const nextCursor = rows.length === limit ? rows[rows.length - 1]!.id.toString() : null;
  const page = rows.map((r) =>
    toMessage(
      r,
      mediaMap.get(r.id.toString()) ?? [],
      r.replyToMessageId ? (replyMap.get(r.replyToMessageId.toString()) ?? null) : null,
      reactionsMap.get(r.id.toString()) ?? [],
      embedMap.get(r.id.toString()) ?? null,
      // Own-message nonces only — the resync merge (app lib/messageSync.ts)
      // matches them to a local pending/failed bubble whose ack was lost.
      viewerId,
    ),
  );
  await attachCalls(page); // docs/CALLS.md — call snapshots on system messages
  return { messages: page, nextCursor };
}

/** Parsed/validated search filters — the route (chats.ts) does the raw
 *  querystring parsing + validation error throwing; this only shapes what it
 *  hands off. `null` fields mean "not filtering on this". */
export interface SearchFilters {
  q: string | null;
  from: bigint | null;
  since: Date | null;
  until: Date | null;
}

/** Escapes ILIKE's special characters so user input is matched as a literal
 *  substring (docs/MESSAGE_SEARCH.md §3.3) — an unescaped `%`/`_` would turn
 *  the pattern into a wildcard, which is both a correctness bug (surprise
 *  matches) and a cheap way to force a full-table scan. Backslash is
 *  Postgres's default ILIKE escape character, so escaping it first (so a
 *  literal backslash in the input doesn't itself become an escape) then
 *  escaping `%`/`_` is enough — no ESCAPE clause needed. */
function escapeLikePattern(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** GET /chats/:id/messages/search — keyset pagination on id DESC, same shape
 *  as `getMessagesPage`. Deliberately does *not* add a blanket
 *  `body IS NOT NULL`: when `q` is set, `ILIKE` against a NULL body is
 *  already false (excluding captionless media naturally); when `q` is
 *  absent (a filter-only search — "everything Alice sent in March",
 *  docs/MESSAGE_SEARCH.md §1), captionless media messages must still be
 *  eligible, and the client renders them with a kind label (§4.4). System
 *  messages are always excluded — they're app-generated noise, not
 *  something a user searched for. */
export async function searchMessages(
  chatId: bigint,
  filters: SearchFilters,
  before: bigint | null,
  limit: number,
  viewerId: bigint,
): Promise<SearchMessagesResponse> {
  const baseConditions = [
    eq(messages.chatId, chatId),
    isNull(messages.deletedAt),
    eq(messages.pendingUpload, false),
    ne(messages.kind, 'system'),
  ];
  if (filters.q) baseConditions.push(ilike(messages.body, `%${escapeLikePattern(filters.q)}%`));
  if (filters.from !== null) baseConditions.push(eq(messages.senderId, filters.from));
  if (filters.since) baseConditions.push(gte(messages.createdAt, filters.since));
  if (filters.until) {
    // `until` is a UTC day bound (inclusive) — the exclusive upper bound is
    // the start of the *next* day (docs/MESSAGE_SEARCH.md §3.3).
    const untilExclusive = new Date(filters.until.getTime() + 24 * 60 * 60 * 1000);
    baseConditions.push(lt(messages.createdAt, untilExclusive));
  }

  const conditions = before !== null ? [...baseConditions, lt(messages.id, before)] : baseConditions;

  const rows = await db
    .select()
    .from(messages)
    .where(and(...conditions))
    .orderBy(desc(messages.id))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const replyToIds = page.map((r) => r.replyToMessageId).filter((id): id is bigint => id !== null);
  const [mediaMap, embedMap, replyMap, reactionsMap] = await Promise.all([
    mediaInfoForMessages(page.map((r) => r.id)),
    embedInfoForMessages(page.map((r) => r.id)),
    replyPreviewsForMessages(replyToIds),
    reactionsForMessages(page.map((r) => r.id), viewerId),
  ]);

  // Total count only on the first page (§3.3) — repaginating the same query
  // on every `before` page would be a wasted COUNT(*) the client never uses.
  let totalCount: number | null = null;
  if (before === null) {
    const countRows = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(and(...baseConditions));
    totalCount = countRows[0]?.count ?? 0;
  }

  return {
    messages: page.map((r) =>
      toMessage(
        r,
        mediaMap.get(r.id.toString()) ?? [],
        r.replyToMessageId ? (replyMap.get(r.replyToMessageId.toString()) ?? null) : null,
        reactionsMap.get(r.id.toString()) ?? [],
        embedMap.get(r.id.toString()) ?? null,
      ),
    ),
    nextCursor: hasMore ? page[page.length - 1]!.id.toString() : null,
    totalCount,
  };
}

// ─── receipts (post-MVP, docs/RECEIPTS.md) ──────────────────────────────────

/** Guard shared by `markRead`/`markDelivered`: a watermark may only advance
 *  to a message id that actually belongs to this chat and is member-visible
 *  (not soft-deleted, not an unpublished upload) — never trust a client-supplied id blindly (CLAUDE.md hard invariant 1's
 *  spirit extended to "don't let a foreign id leak into another chat's
 *  watermark"). */
async function messageExistsInChat(chatId: bigint, messageId: bigint): Promise<boolean> {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, messageId),
        eq(messages.chatId, chatId),
        isNull(messages.deletedAt),
        eq(messages.pendingUpload, false),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** Advances the caller's read watermark (docs/RECEIPTS.md §3) — guarded
 *  monotonic: `WHERE last_read_message_id IS NULL OR < :id`, so a stale
 *  client (reconnect race, out-of-order request) can never move it
 *  backwards. Throws a validation error on a foreign/garbage message id
 *  rather than silently no-oping — REST callers surface that as a 400; the
 *  WS delivered-ack handler (ws.ts) catches it per-item instead. Returns
 *  whether a row actually changed, so the caller can skip broadcasting a
 *  phantom WS frame (same "no phantom frame" rule as edit/delete). */
export async function markRead(chatId: bigint, userId: bigint, messageId: bigint): Promise<boolean> {
  if (!(await messageExistsInChat(chatId, messageId))) throw validation('invalid message id');
  const updated = await db
    .update(chatMembers)
    .set({ lastReadMessageId: messageId })
    .where(
      and(
        eq(chatMembers.chatId, chatId),
        eq(chatMembers.userId, userId),
        or(isNull(chatMembers.lastReadMessageId), lt(chatMembers.lastReadMessageId, messageId)),
      ),
    )
    .returning({ userId: chatMembers.userId });
  return updated.length > 0;
}

/** Advances the caller's *delivered* watermark — true device-delivery, not
 *  just "the server persisted it" (owner decision 2026-07-23, docs/RECEIPTS.md
 *  §1/§3). Same guarded-monotonic/validation shape as `markRead`; the two are
 *  independent watermarks — `POST /chats/:id/read` calls both (reading
 *  implies delivery) but this also advances on its own via a client
 *  delivered.ack (ws.ts), with no read implied. */
export async function markDelivered(chatId: bigint, userId: bigint, messageId: bigint): Promise<boolean> {
  if (!(await messageExistsInChat(chatId, messageId))) throw validation('invalid message id');
  const updated = await db
    .update(chatMembers)
    .set({ lastDeliveredMessageId: messageId })
    .where(
      and(
        eq(chatMembers.chatId, chatId),
        eq(chatMembers.userId, userId),
        or(isNull(chatMembers.lastDeliveredMessageId), lt(chatMembers.lastDeliveredMessageId, messageId)),
      ),
    )
    .returning({ userId: chatMembers.userId });
  return updated.length > 0;
}

/** GET /chats/:id/receipts — every member's watermarks, viewer included (the
 *  client ignores its own row per the DTO's doc comment). One flat select;
 *  no join needed since chat_members already carries both watermarks. */
export async function listReceipts(chatId: bigint): Promise<ChatReceipt[]> {
  const rows = await db
    .select({
      userId: chatMembers.userId,
      lastReadMessageId: chatMembers.lastReadMessageId,
      lastDeliveredMessageId: chatMembers.lastDeliveredMessageId,
    })
    .from(chatMembers)
    .where(eq(chatMembers.chatId, chatId));
  return rows.map((r) => ({
    userId: r.userId.toString(),
    lastReadMessageId: r.lastReadMessageId?.toString() ?? null,
    lastDeliveredMessageId: r.lastDeliveredMessageId?.toString() ?? null,
  }));
}

// ─── idempotent sends (PROJECT.md §14, 2026-11-18) ──────────────────────────
//
// `message.send` persists the frame's `reqId` as `messages.client_nonce`, with
// a partial unique index on (sender_id, client_nonce). The failure this
// closes: on a flaky radio the frame lands but the `message.new` ack doesn't,
// the client's 10s backstop flips the bubble to failed, and Retry used to
// insert a second copy. Now a retry reuses the reqId and gets the original
// row back. Scoped per SENDER, so another member can never collide with (or
// probe for) your nonces.

/** A `message.send` reqId we're willing to persist as a nonce, else null —
 *  absent/odd ids just send un-deduped, exactly as before this existed. The
 *  charset covers `crypto.randomUUID()` and anything similarly boring. */
export function parseClientNonce(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length < 8 || raw.length > ChatLimits.clientNonceMax) return null;
  return /^[A-Za-z0-9_-]+$/.test(raw) ? raw : null;
}

export interface SendMessageResult {
  message: MessageDto;
  /** True when `clientNonce` matched a message this sender already sent: the
   *  caller acks the sender with `message` but must NOT re-broadcast or
   *  re-push — every member already got the original. */
  duplicate: boolean;
}

/** The sender's existing message for `nonce`, as a full DTO (media, embed,
 *  reactions — whatever it has accumulated since), or null. A nonce reused
 *  across chats is a client bug or a probe; refuse it rather than ack a
 *  message from a chat the frame didn't name. */
export async function messageByClientNonce(
  chatId: bigint,
  senderId: bigint,
  nonce: string,
): Promise<MessageDto | null> {
  const rows = await db
    .select()
    .from(messages)
    .where(and(eq(messages.senderId, senderId), eq(messages.clientNonce, nonce)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.chatId !== chatId) throw validation('reqId already used for another chat');
  return messageDtoFor(row, senderId);
}

/** Stamps `nonce` onto a message that was inserted without one — the embed
 *  path, whose insert lives in embeds/service.ts `createEmbedMessage`.
 *  Returns false if a concurrent send with the same nonce already holds it
 *  (unique violation), in which case the caller's row is the duplicate.
 *  ⚠️ Interim: if `createEmbedMessage` ever takes the nonce into its own
 *  insert (with the same ON CONFLICT handling as `sendTextMessage`), this and
 *  its caller in ws.ts go away. */
export async function claimClientNonce(messageId: bigint, nonce: string): Promise<boolean> {
  try {
    await db.update(messages).set({ clientNonce: nonce }).where(eq(messages.id, messageId));
    return true;
  } catch (e) {
    if (typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505') return false;
    throw e;
  }
}

/** Soft-deletes a row that lost a nonce race (see `claimClientNonce`) before
 *  anyone was told about it — never broadcast, so no WS frame is owed. */
export async function discardDuplicateSend(messageId: bigint): Promise<void> {
  await db.update(messages).set({ deletedAt: new Date() }).where(eq(messages.id, messageId));
}

/** Persist a text message. Stage 2 only supports `kind: 'text'` — media kinds
 *  arrive in Stage 3 via the upload-complete flow, not this path. `replyToId`
 *  is post-MVP; a brand-new message never has reactions yet. `clientNonce`
 *  (from `parseClientNonce`) makes the insert idempotent per sender. */
export async function sendTextMessage(
  chatId: bigint,
  senderId: bigint,
  body: string,
  replyToId?: bigint,
  clientNonce: string | null = null,
): Promise<SendMessageResult> {
  const trimmed = body.trim();
  if (!trimmed) throw validation('message body cannot be empty');
  if (trimmed.length > ChatLimits.messageBodyMax) {
    throw validation(`message too long (max ${ChatLimits.messageBodyMax} characters)`);
  }
  if (replyToId !== undefined) await assertReplyTarget(chatId, replyToId);

  const inserted = await db
    .insert(messages)
    .values({ chatId, senderId, kind: 'text', body: trimmed, replyToMessageId: replyToId ?? null, clientNonce })
    // Must name the partial index's predicate for Postgres to infer it as the
    // arbiter. Raw on purpose: an ON CONFLICT index predicate can't carry the
    // table-qualified column drizzle would render.
    .onConflictDoNothing({ target: [messages.senderId, messages.clientNonce], where: sql.raw('client_nonce IS NOT NULL') })
    .returning();
  const row = inserted[0];
  if (!row) {
    // Conflict ⇒ clientNonce was non-null and this sender already used it.
    // The ws.ts pre-check normally catches a retry before we get here; this
    // is the two-frames-in-flight race.
    const existing = clientNonce ? await messageByClientNonce(chatId, senderId, clientNonce) : null;
    if (!existing) throw new Error('sendTextMessage: nonce conflict but no existing row');
    return { message: existing, duplicate: true };
  }
  const replyTo = await replyPreviewFor(row.replyToMessageId);
  return { message: toMessage(row, [], replyTo, []), duplicate: false };
}

// ─── message deletion (Stage 6 / BACKBONE §2 item 11, docs/archive/MESSAGE_DELETE.md) ──

function parseMessageId(raw: string): bigint {
  try {
    return BigInt(raw);
  } catch {
    throw validation('invalid message id');
  }
}

/** Parses + dedupes a message-id batch and enforces the size ceiling. Shared
 *  by soft-delete and restore — both are all-or-nothing batch ops. */
function parseMessageIdBatch(rawIds: string[]): bigint[] {
  if (!Array.isArray(rawIds) || rawIds.length === 0) throw validation('messageIds must be a non-empty array');
  if (rawIds.length > ChatLimits.deleteBatchMax) {
    throw validation(`batches are limited to ${ChatLimits.deleteBatchMax} messages`);
  }
  return Array.from(new Set(rawIds.map(parseMessageId)));
}

/** Loads message rows by id and enforces "every id belongs to this chat and
 *  was sent by this caller" as a single all-or-nothing check — a missing id,
 *  a wrong-chat id, or someone else's message throws 403 for the *whole*
 *  batch and nothing is written (docs/archive/MESSAGE_DELETE.md §3: "Partial success
 *  is a worse UX than a clean refusal and leaks which ids exist"). */
async function loadOwnMessagesOrThrow(chatId: bigint, senderId: bigint, ids: bigint[]) {
  const rows = await db.select().from(messages).where(inArray(messages.id, ids));
  if (rows.length !== ids.length || rows.some((r) => r.chatId !== chatId || r.senderId !== senderId)) {
    throw forbidden('all messages must be your own, in this chat');
  }
  return rows;
}

/** Soft-deletes the caller's own messages in this chat (CLAUDE.md #8: sets
 *  `deleted_at` only — never `DELETE`, never touches media/R2/tags, those
 *  belong to the iceboxed hard wipe). Idempotent: an already-deleted id is a
 *  no-op; the returned list is only the ids that actually transitioned, so
 *  the caller's WS broadcast never announces a phantom change. */
export async function softDeleteMessages(viewerId: bigint, chatId: bigint, rawIds: string[]): Promise<string[]> {
  await assertMember(viewerId, chatId);
  const ids = parseMessageIdBatch(rawIds);
  const rows = await loadOwnMessagesOrThrow(chatId, viewerId, ids);

  const toDelete = rows.filter((r) => r.deletedAt === null).map((r) => r.id);
  if (toDelete.length === 0) return [];
  await db.update(messages).set({ deletedAt: new Date() }).where(inArray(messages.id, toDelete));
  return toDelete.map((id) => id.toString());
}

/** Restores messages the caller previously soft-deleted (the undo toast).
 *  Same all-or-nothing ownership rule as `softDeleteMessages`. Deliberately
 *  has no server-side time limit — the ~10s undo window is purely the
 *  client toast's lifetime; this is the seed a future trash page could grow
 *  from, at no cost now. Returns full DTOs (with fresh media URLs), not just
 *  ids: other members already dropped their local copy on `message.deleted`
 *  and can't reconstruct it from an id alone. */
export async function restoreMessages(viewerId: bigint, chatId: bigint, rawIds: string[]): Promise<MessageDto[]> {
  await assertMember(viewerId, chatId);
  const ids = parseMessageIdBatch(rawIds);
  const rows = await loadOwnMessagesOrThrow(chatId, viewerId, ids);

  // A never-published upload (`pending_upload`, see the visibility rule at
  // the top) is discarded by soft-delete, not hidden by it — restoring one
  // would broadcast a bytes-less "processing" bubble to every member, so it
  // is a silent no-op like an already-live row.
  const toRestore = rows.filter((r) => r.deletedAt !== null && !r.pendingUpload).map((r) => r.id);
  if (toRestore.length === 0) return [];
  await db.update(messages).set({ deletedAt: null }).where(inArray(messages.id, toRestore));

  const restoredRows = await db.select().from(messages).where(inArray(messages.id, toRestore));
  const replyToIds = restoredRows.map((r) => r.replyToMessageId).filter((id): id is bigint => id !== null);
  const [mediaMap, embedMap, replyMap, reactionsMap] = await Promise.all([
    mediaInfoForMessages(toRestore),
    embedInfoForMessages(toRestore),
    replyPreviewsForMessages(replyToIds),
    reactionsForMessages(toRestore, viewerId),
  ]);
  const restored = restoredRows.map((r) =>
    toMessage(
      r,
      mediaMap.get(r.id.toString()) ?? [],
      r.replyToMessageId ? (replyMap.get(r.replyToMessageId.toString()) ?? null) : null,
      reactionsMap.get(r.id.toString()) ?? [],
      embedMap.get(r.id.toString()) ?? null,
    ),
  );
  await attachCalls(restored);
  return restored;
}

// ─── message edit (post-MVP, docs/MESSAGE_EDIT.md) ──────────────────────

/** Kinds an edit may touch — text messages and media captions. Voice and
 *  system messages are excluded (docs/MESSAGE_EDIT.md §1 "explicitly out of
 *  scope"). */
const EDITABLE_KINDS = new Set(['text', 'image', 'video']);

export interface EditMessageResult {
  message: MessageDto;
  /** False on a no-op edit (trimmed body equals the current body) — the
   *  route skips the WS broadcast in that case, same "no phantom frame" rule
   *  as `softDeleteMessages`/`restoreMessages`. */
  changed: boolean;
}

async function messageDtoFor(row: typeof messages.$inferSelect, viewerId: bigint): Promise<MessageDto> {
  const [replyTo, mediaMap, embedMap, reactionsMap] = await Promise.all([
    replyPreviewFor(row.replyToMessageId),
    mediaInfoForMessages([row.id]),
    embedInfoForMessages([row.id]),
    reactionsForMessages([row.id], viewerId),
  ]);
  return toMessage(
    row,
    mediaMap.get(row.id.toString()) ?? [],
    replyTo,
    reactionsMap.get(row.id.toString()) ?? [],
    embedMap.get(row.id.toString()) ?? null,
  );
}

/** Edits the caller's own message body in place (own messages only, body
 *  only — text messages and media captions; the edit never touches `media`).
 *  No time limit (owner decision, docs/MESSAGE_EDIT.md §1 — fits the closed-
 *  friend-circle trust model). Same all-or-nothing 403 posture as
 *  `softDeleteMessages`: membership + ownership are enforced here, not the
 *  route. Ordering deliberately checks "does this message exist, in this
 *  chat" before ownership so a wrong-chat id 404s rather than leaking that a
 *  message with that id exists somewhere else; soft-deleted messages also
 *  404 (not editable) rather than 403, since "not found" is exactly how every
 *  other read path already treats a deleted row (`getMessagesPage` etc.). */
export async function editMessage(
  viewerId: bigint,
  chatId: bigint,
  messageId: bigint,
  rawBody: string,
): Promise<EditMessageResult> {
  await assertMember(viewerId, chatId);

  const rows = await db.select().from(messages).where(eq(messages.id, messageId));
  const row = rows[0];
  if (!row || row.chatId !== chatId) throw notFound('message not found');
  if (row.senderId !== viewerId) throw forbidden('you can only edit your own messages');
  // Unpublished uploads 404 like deleted rows (visibility rule, top of file).
  if (row.deletedAt !== null || row.pendingUpload) throw notFound('message not found');
  if (!EDITABLE_KINDS.has(row.kind)) throw validation('this message cannot be edited');

  const trimmed = typeof rawBody === 'string' ? rawBody.trim() : '';
  if (!trimmed) throw validation('message body cannot be empty');
  if (trimmed.length > ChatLimits.messageBodyMax) {
    throw validation(`message too long (max ${ChatLimits.messageBodyMax} characters)`);
  }

  // No-op guard: an edit that doesn't actually change the body returns the
  // message unchanged and tells the route not to broadcast anything.
  if (row.body === trimmed) {
    return { message: await messageDtoFor(row, viewerId), changed: false };
  }

  const updated = await db
    .update(messages)
    .set({ body: trimmed, editedAt: new Date() })
    .where(eq(messages.id, messageId))
    .returning();
  const updatedRow = updated[0]!;
  return { message: await messageDtoFor(updatedRow, viewerId), changed: true };
}
