import crypto from "crypto";
import { withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  EncryptedEnvelope,
  MessageAttachmentMetadata,
  MessageContentType,
  MessageReactionSummary,
  MessageResponse,
  MessageStatusType,
} from "./messages.types";

export const MESSAGE_BATCH_SIZE = 100;
export const MESSAGE_BATCH_TIMEOUT_MS = 5 * 60 * 1000;
export const MESSAGE_BATCH_RETRY_BASE_MS = 1_000;
export const MESSAGE_BATCH_RETRY_MAX_MS = 30_000;
export const MESSAGE_BATCH_MAX_QUEUE_SIZE = 2_000;
const DEFAULT_MESSAGE_BATCH_MAX_QUEUE_BYTES = 32 * 1024 * 1024;
const parsedMaxQueueBytesEnv = Number(process.env.MESSAGE_BATCH_MAX_QUEUE_BYTES);
export const MESSAGE_BATCH_MAX_QUEUE_BYTES =
  Number.isFinite(parsedMaxQueueBytesEnv) && parsedMaxQueueBytesEnv > 0
    ? Math.floor(parsedMaxQueueBytesEnv)
    : DEFAULT_MESSAGE_BATCH_MAX_QUEUE_BYTES;
export const MESSAGE_BATCH_EARLY_FLUSH_BYTE_RATIO = 0.8;
export const MESSAGE_BATCH_SHUTDOWN_TIMEOUT_MS = 5_000;

const PERMANENT_PG_ERROR_CODES = new Set([
  "23503", // foreign_key_violation
  "23502", // not_null_violation
  "23514", // check_violation
  "22P02", // invalid_text_representation
  "22001", // string_data_right_truncation
  "22003", // numeric_value_out_of_range
]);

function getPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  return (error as { code?: string }).code;
}

function getPgErrorConstraint(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  return (error as { constraint?: string }).constraint;
}

export function isPermanentConstraintError(error: unknown): boolean {
  const code = getPgErrorCode(error);
  return typeof code === "string" && PERMANENT_PG_ERROR_CODES.has(code);
}

export interface QueuedAttachmentRecord {
  id: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  cloudinaryPublicId: string;
  cloudinaryUrl: string;
  cloudinaryResourceType: string;
}

export interface QueuedMessageInput {
  id?: string;
  conversationId: string;
  senderId: string;
  replyToId: string | null;
  content: string;
  messageType: MessageContentType;
  expiresAt: Date | null;
  isEncrypted: boolean;
  encryptionVersion: number | null;
  senderDeviceId: number | null;
  encryptedEnvelopes: EncryptedEnvelope[] | null;
  clientMessageId: string | null;
  disappearingTtlSeconds: number | null;
  firstReadAt?: Date | null;
  readCompletedAt?: Date | null;
  isPinned?: boolean;
  pinnedBy?: string | null;
  pinnedAt?: Date | null;
  forwardedFromId?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
  deletedAt?: Date | null;
  attachment?: QueuedAttachmentRecord | null;
  recipientStatuses: Array<{ userId: string; status: MessageStatusType }>;
}

export interface QueuedMessageRecord {
  id: string;
  conversationId: string;
  senderId: string;
  replyToId: string | null;
  content: string;
  messageType: MessageContentType;
  expiresAt: Date | null;
  isEncrypted: boolean;
  encryptionVersion: number | null;
  senderDeviceId: number | null;
  encryptedEnvelopes: EncryptedEnvelope[] | null;
  clientMessageId: string | null;
  disappearingTtlSeconds: number | null;
  firstReadAt: Date | null;
  readCompletedAt: Date | null;
  isPinned: boolean;
  pinnedBy: string | null;
  pinnedAt: Date | null;
  forwardedFromId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
  attachment: QueuedAttachmentRecord | null;
  recipientStatuses: Map<string, MessageStatusType>;
  statusUpdatedAt: Date;
  reactions: Map<string, string>;
  starredBy: Set<string>;
  enqueuedAt: number;
  estimatedBytes: number;
}

export interface BatcherOptions {
  batchSize?: number;
  flushTimeoutMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxQueueSize?: number;
  maxQueueBytes?: number;
  earlyFlushByteRatio?: number;
  onMessagesDiscarded?: (messageIds: string[]) => void;
}

export interface QueuedLoveInput {
  statusId: string;
  userId: string;
  reacted: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface QueuedLoveRecord {
  key: string;
  statusId: string;
  userId: string;
  reacted: boolean;
  createdAt: Date;
  updatedAt: Date;
  enqueuedAt: number;
  seq: number;
  estimatedBytes: number;
}

const QUEUED_LOVE_RECORD_BYTES = 256;

export function estimateQueuedLoveBytes(
  love:
    | QueuedLoveInput
    | Pick<QueuedLoveRecord, "statusId" | "userId">
): number {
  return (
    QUEUED_LOVE_RECORD_BYTES +
    Buffer.byteLength(love.statusId ?? "", "utf8") +
    Buffer.byteLength(love.userId ?? "", "utf8")
  );
}

export interface QueueCapacityReservation {
  bytes: number;
  released: boolean;
  consumed: boolean;
  release: () => void;
}

export interface InFlightSendOperation {
  id: string;
  finished: boolean;
  finish: () => void;
}

export function estimateQueuedMessageBytes(
  msg:
    | QueuedMessageInput
    | Pick<
        QueuedMessageRecord,
        | "content"
        | "replyToId"
        | "clientMessageId"
        | "forwardedFromId"
        | "pinnedBy"
        | "encryptedEnvelopes"
        | "attachment"
        | "recipientStatuses"
        | "reactions"
        | "starredBy"
      >
): number {
  let bytes = 256;
  bytes += Buffer.byteLength(msg.content ?? "", "utf8");
  if (msg.replyToId) bytes += 36;
  if (msg.clientMessageId) bytes += 36;
  if (msg.forwardedFromId) bytes += 36;
  if (msg.pinnedBy) bytes += 36;

  if (Array.isArray(msg.encryptedEnvelopes)) {
    for (const env of msg.encryptedEnvelopes) {
      bytes += 48 + Buffer.byteLength(env.body ?? "", "utf8");
    }
  }

  if (msg.attachment) {
    bytes +=
      128 +
      Buffer.byteLength(msg.attachment.fileName ?? "", "utf8") +
      Buffer.byteLength(msg.attachment.mimeType ?? "", "utf8") +
      Buffer.byteLength(msg.attachment.cloudinaryPublicId ?? "", "utf8") +
      Buffer.byteLength(msg.attachment.cloudinaryUrl ?? "", "utf8") +
      Buffer.byteLength(msg.attachment.cloudinaryResourceType ?? "", "utf8");
  }

  if (msg.recipientStatuses instanceof Map) {
    bytes += msg.recipientStatuses.size * 48;
  } else if (Array.isArray(msg.recipientStatuses)) {
    bytes += msg.recipientStatuses.length * 48;
  }

  if ("reactions" in msg && msg.reactions instanceof Map) {
    for (const [uid, emoji] of msg.reactions.entries()) {
      bytes += Buffer.byteLength(uid, "utf8") + Buffer.byteLength(emoji, "utf8") + 16;
    }
  }

  if ("starredBy" in msg && msg.starredBy instanceof Set) {
    bytes += msg.starredBy.size * 40;
  }

  return bytes;
}

export function computeAggregatedStatus(
  recipientStatuses: Map<string, MessageStatusType>
): MessageStatusType {
  if (recipientStatuses.size === 0) return "sent";
  let allRead = true;
  let anyDeliveredOrRead = false;
  for (const status of recipientStatuses.values()) {
    if (status !== "read") {
      allRead = false;
    }
    if (status === "delivered" || status === "read") {
      anyDeliveredOrRead = true;
    }
  }
  if (allRead) return "read";
  if (anyDeliveredOrRead) return "delivered";
  return "sent";
}

export function mapQueuedMessageToResponse(
  msg: QueuedMessageRecord,
  viewerUserId: string
): MessageResponse {
  const attachment: MessageAttachmentMetadata | undefined =
    !msg.deletedAt && msg.attachment
      ? {
          id: msg.attachment.id,
          fileName: msg.attachment.fileName,
          mimeType: msg.attachment.mimeType,
          byteSize: Math.max(0, Number(msg.attachment.byteSize || 0)),
          url: `/messages/attachments/${msg.attachment.id}`,
        }
      : undefined;

  const reactionGroups = new Map<string, string[]>();
  for (const [uid, emoji] of msg.reactions.entries()) {
    const users = reactionGroups.get(emoji) ?? [];
    users.push(uid);
    reactionGroups.set(emoji, users);
  }
  const reactions: MessageReactionSummary[] = Array.from(
    reactionGroups.entries()
  ).map(([emoji, userIds]) => ({
    emoji,
    count: userIds.length,
    userIds,
    reactedByMe: userIds.includes(viewerUserId),
  }));

  const status: MessageStatusType =
    msg.senderId === viewerUserId
      ? computeAggregatedStatus(msg.recipientStatuses)
      : (msg.recipientStatuses.get(viewerUserId) ?? "sent");

  const scopedEnvelopes =
    msg.isEncrypted && Array.isArray(msg.encryptedEnvelopes)
      ? msg.encryptedEnvelopes.filter(
          (env) => env.recipientUserId === viewerUserId
        )
      : null;

  return {
    id: msg.id,
    conversationId: msg.conversationId,
    senderId: msg.senderId,
    replyToId: msg.replyToId,
    content: msg.deletedAt ? "This message was deleted" : msg.content,
    messageType: msg.messageType,
    ...(attachment ? { attachment } : {}),
    reactions,
    isPinned: msg.isPinned,
    pinnedBy: msg.pinnedBy,
    pinnedAt: msg.pinnedAt ? msg.pinnedAt.toISOString() : null,
    isStarred: msg.starredBy.has(viewerUserId),
    forwardedFromId: msg.forwardedFromId,
    isForwarded: Boolean(msg.forwardedFromId),
    clientMessageId: msg.clientMessageId,
    disappearingTtlSeconds: msg.disappearingTtlSeconds,
    firstReadAt: msg.firstReadAt ? msg.firstReadAt.toISOString() : null,
    readCompletedAt: msg.readCompletedAt
      ? msg.readCompletedAt.toISOString()
      : null,
    expiresAt: msg.expiresAt ? msg.expiresAt.toISOString() : null,
    isEncrypted: msg.isEncrypted,
    encryptionVersion: msg.encryptionVersion,
    senderDeviceId: msg.senderDeviceId,
    encryptedEnvelopes: scopedEnvelopes,
    persisted: false,
    status,
    createdAt: msg.createdAt.toISOString(),
    updatedAt: msg.updatedAt.toISOString(),
    deletedAt: msg.deletedAt ? msg.deletedAt.toISOString() : null,
  };
}

export class GlobalMessageBatcher {
  private readonly batchSize: number;
  private readonly flushTimeoutMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly maxQueueSize: number;
  private readonly maxQueueBytes: number;
  private readonly earlyFlushBytesThreshold: number;
  private onMessagesDiscarded?: (messageIds: string[]) => void;

  private queue: QueuedMessageRecord[] = [];
  private loveQueue = new Map<string, QueuedLoveRecord>();
  private totalQueueBytes = 0;
  private reservedCount = 0;
  private reservedBytes = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private activeFlushPromise: Promise<boolean> | null = null;
  private activeShutdownPromise: Promise<boolean> | null = null;
  private activeBatchIds = new Set<string>();
  private activeConversationIds = new Set<string>();
  private activeLoveBatchSeq = new Map<string, number>();
  private activeSendOperations = new Set<string>();
  private sendIdleWaiters: Array<() => void> = [];
  private inFlightClientMessages = new Map<string, Promise<MessageResponse>>();
  private loveLocks = new Map<string, Promise<unknown>>();
  private deletedStatusIds = new Map<string, number>();
  private deletedConversationIds = new Map<string, number>();
  private attachmentDiscardHandlers = new Set<
    (attachment: QueuedAttachmentRecord) => void
  >();
  private nextLoveSeq = 0;
  private consecutiveFailures = 0;
  private shuttingDown = false;
  private lastTimestampMs = 0;
  private dbClockOffsetMs = 0;
  private flushEpoch = 0;

  constructor(options: BatcherOptions = {}) {
    this.batchSize = Math.max(1, options.batchSize ?? MESSAGE_BATCH_SIZE);
    this.flushTimeoutMs = Math.max(
      1,
      options.flushTimeoutMs ?? MESSAGE_BATCH_TIMEOUT_MS
    );
    this.retryBaseMs = Math.max(
      10,
      options.retryBaseMs ?? MESSAGE_BATCH_RETRY_BASE_MS
    );
    this.retryMaxMs = Math.max(
      this.retryBaseMs,
      options.retryMaxMs ?? MESSAGE_BATCH_RETRY_MAX_MS
    );
    this.maxQueueSize = Math.max(
      this.batchSize,
      options.maxQueueSize ?? MESSAGE_BATCH_MAX_QUEUE_SIZE
    );
    this.maxQueueBytes = Math.max(
      1,
      options.maxQueueBytes ?? MESSAGE_BATCH_MAX_QUEUE_BYTES
    );
    const ratio =
      options.earlyFlushByteRatio ?? MESSAGE_BATCH_EARLY_FLUSH_BYTE_RATIO;
    const validRatio =
      Number.isFinite(ratio) && ratio > 0 && ratio <= 1
        ? ratio
        : MESSAGE_BATCH_EARLY_FLUSH_BYTE_RATIO;
    this.earlyFlushBytesThreshold = Math.max(
      1,
      Math.floor(this.maxQueueBytes * validRatio)
    );
    this.onMessagesDiscarded = options.onMessagesDiscarded;
  }

  setOnMessagesDiscarded(handler: ((messageIds: string[]) => void) | undefined): void {
    this.onMessagesDiscarded = handler;
  }

  setDbClockOffsetMs(offsetMs: number): void {
    if (Number.isFinite(offsetMs)) {
      this.dbClockOffsetMs = offsetMs;
    }
  }

  nowAligned(): Date {
    return new Date(Date.now() + this.dbClockOffsetMs);
  }

  nextMonotonicTimestamp(): Date {
    const now = Date.now() + this.dbClockOffsetMs;
    this.lastTimestampMs =
      now > this.lastTimestampMs ? now : this.lastTimestampMs + 1;
    return new Date(this.lastTimestampMs);
  }

  getQueueLength(): number {
    return this.queue.length;
  }

  getLoveQueueLength(): number {
    return this.loveQueue.size;
  }

  getTotalPendingCount(): number {
    return this.queue.length + this.loveQueue.size;
  }

  getMaxQueueSize(): number {
    return this.maxQueueSize;
  }

  getQueueBytes(): number {
    return this.totalQueueBytes;
  }

  getMaxQueueBytes(): number {
    return this.maxQueueBytes;
  }

  getEarlyFlushByteThreshold(): number {
    return this.earlyFlushBytesThreshold;
  }

  getReservedCount(): number {
    return this.reservedCount;
  }

  getReservedBytes(): number {
    return this.reservedBytes;
  }

  isQueueFull(additionalBytes = 0, additionalItems = 1): boolean {
    return (
      this.getTotalPendingCount() + this.reservedCount + additionalItems >
        this.maxQueueSize ||
      this.totalQueueBytes + this.reservedBytes + additionalBytes >
        this.maxQueueBytes
    );
  }

  reserveCapacity(
    estimatedBytes: number,
    options?: { operation?: InFlightSendOperation | null }
  ): QueueCapacityReservation {
    if (this.shuttingDown && !this.isActiveSendOperation(options?.operation)) {
      throw new AppError(
        "Server is shutting down; message cannot be queued",
        503,
        "SERVER_SHUTTING_DOWN"
      );
    }

    const bytes = Math.max(0, Math.ceil(estimatedBytes));
    if (this.isQueueFull(bytes)) {
      throw new AppError(
        "Messaging queue is temporarily at capacity; please retry shortly",
        503,
        "MESSAGE_QUEUE_OVERLOADED"
      );
    }

    this.reservedCount += 1;
    this.reservedBytes += bytes;

    const reservation: QueueCapacityReservation = {
      bytes,
      released: false,
      consumed: false,
      release: () => {
        if (reservation.released || reservation.consumed) return;
        reservation.released = true;
        this.reservedCount = Math.max(0, this.reservedCount - 1);
        this.reservedBytes = Math.max(0, this.reservedBytes - reservation.bytes);
      },
    };
    return reservation;
  }

  adjustReservation(
    reservation: QueueCapacityReservation,
    input: QueuedMessageInput
  ): void {
    if (reservation.released || reservation.consumed) {
      throw new AppError(
        "Queue capacity reservation is no longer active",
        503,
        "MESSAGE_QUEUE_OVERLOADED"
      );
    }
    const actualBytes = estimateQueuedMessageBytes(input);
    const delta = actualBytes - reservation.bytes;
    if (delta > 0) {
      if (this.totalQueueBytes + this.reservedBytes + delta > this.maxQueueBytes) {
        throw new AppError(
          "Messaging queue is temporarily at capacity; please retry shortly",
          503,
          "MESSAGE_QUEUE_OVERLOADED"
        );
      }
      this.reservedBytes += delta;
    } else if (delta < 0) {
      this.reservedBytes = Math.max(0, this.reservedBytes + delta);
    }
    reservation.bytes = actualBytes;
  }

  private recalculateQueueBytes(): void {
    let total = 0;
    for (const msg of this.queue) {
      msg.estimatedBytes = estimateQueuedMessageBytes(msg);
      total += msg.estimatedBytes;
    }
    for (const love of this.loveQueue.values()) {
      love.estimatedBytes = estimateQueuedLoveBytes(love);
      total += love.estimatedBytes;
    }
    this.totalQueueBytes = total;
  }

  refreshMessageBytes(messageId: string): void {
    const msg = this.getById(messageId);
    if (!msg) return;
    const prev = msg.estimatedBytes;
    const next = estimateQueuedMessageBytes(msg);
    msg.estimatedBytes = next;
    this.totalQueueBytes = Math.max(0, this.totalQueueBytes - prev + next);
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getInFlightSendCount(): number {
    return this.activeSendOperations.size;
  }

  beginSendOperation(): InFlightSendOperation {
    if (this.shuttingDown) {
      throw new AppError(
        "Server is shutting down; message cannot be queued",
        503,
        "SERVER_SHUTTING_DOWN"
      );
    }

    const id = crypto.randomUUID();
    this.activeSendOperations.add(id);

    const op: InFlightSendOperation = {
      id,
      finished: false,
      finish: () => {
        if (op.finished) return;
        op.finished = true;
        this.activeSendOperations.delete(id);
        if (this.activeSendOperations.size === 0 && this.sendIdleWaiters.length > 0) {
          const waiters = this.sendIdleWaiters;
          this.sendIdleWaiters = [];
          for (const resolve of waiters) {
            resolve();
          }
        }
      },
    };
    return op;
  }

  private isActiveSendOperation(operation?: InFlightSendOperation | null): boolean {
    return Boolean(
      operation && !operation.finished && this.activeSendOperations.has(operation.id)
    );
  }

  async waitForInFlightSendOperations(): Promise<void> {
    if (this.activeSendOperations.size === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.sendIdleWaiters.push(resolve);
    });
  }

  beginShutdown(): void {
    this.shuttingDown = true;
    this.clearFlushTimer();
    this.clearRetryTimer();
  }

  getFlushEpoch(): number {
    return this.flushEpoch;
  }

  isFlushInProgress(): boolean {
    return this.activeFlushPromise !== null;
  }

  isFlushingMessage(messageId: string): boolean {
    return this.activeBatchIds.has(messageId);
  }

  isFlushingConversation(conversationId: string): boolean {
    return this.activeConversationIds.has(conversationId);
  }

  async waitForActiveFlush(): Promise<void> {
    if (this.activeFlushPromise) {
      await this.activeFlushPromise.catch(() => false);
    }
  }

  /**
   * Coalesces concurrent sendMessage calls carrying the same
   * (conversationId, senderId, clientMessageId) before they reach enqueue()
   * so two concurrent retries never mint distinct message UUIDs.
   */
  async runWithClientMessageIdCoalescing(
    conversationId: string,
    senderId: string,
    clientMessageId: string | undefined,
    runner: () => Promise<MessageResponse>
  ): Promise<MessageResponse> {
    if (!clientMessageId) {
      return runner();
    }

    const key = `${conversationId}:${senderId}:${clientMessageId}`;
    const existingFlight = this.inFlightClientMessages.get(key);
    if (existingFlight) {
      const firstResult = await existingFlight;
      return { ...firstResult, deduped: true };
    }

    const promise = runner();
    this.inFlightClientMessages.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightClientMessages.get(key) === promise) {
        this.inFlightClientMessages.delete(key);
      }
    }
  }

  enqueue(
    input: QueuedMessageInput,
    reservation?: QueueCapacityReservation,
    options?: { operation?: InFlightSendOperation | null }
  ): QueuedMessageRecord {
    if (this.shuttingDown && !this.isActiveSendOperation(options?.operation)) {
      reservation?.release();
      throw new AppError(
        "Server is shutting down; message cannot be queued",
        503,
        "SERVER_SHUTTING_DOWN"
      );
    }

    if (this.isConversationDeleted(input.conversationId)) {
      reservation?.release();
      if (input.attachment) {
        this.notifyDiscardedAttachments([input.attachment]);
      }
      throw new AppError(
        "You do not have access to this conversation",
        403,
        "FORBIDDEN_CONVERSATION"
      );
    }

    if (input.clientMessageId) {
      const existing = this.findByClientMessageId(
        input.conversationId,
        input.senderId,
        input.clientMessageId
      );
      if (existing) {
        reservation?.release();
        return existing;
      }
    }

    const estimatedBytes = estimateQueuedMessageBytes(input);

    if (reservation && !reservation.released && !reservation.consumed) {
      this.reservedCount = Math.max(0, this.reservedCount - 1);
      this.reservedBytes = Math.max(0, this.reservedBytes - reservation.bytes);
      reservation.consumed = true;
    }

    if (
      this.getTotalPendingCount() + this.reservedCount >= this.maxQueueSize ||
      this.totalQueueBytes + this.reservedBytes + estimatedBytes >
        this.maxQueueBytes
    ) {
      throw new AppError(
        "Messaging queue is temporarily at capacity; please retry shortly",
        503,
        "MESSAGE_QUEUE_OVERLOADED"
      );
    }

    const wasCombinedEmpty =
      this.queue.length === 0 && this.loveQueue.size === 0;
    const createdAt = input.createdAt ?? this.nextMonotonicTimestamp();
    const updatedAt = input.updatedAt ?? createdAt;

    const record: QueuedMessageRecord = {
      id: input.id ?? crypto.randomUUID(),
      conversationId: input.conversationId,
      senderId: input.senderId,
      replyToId: input.replyToId,
      content: input.content,
      messageType: input.messageType,
      expiresAt: input.expiresAt,
      isEncrypted: input.isEncrypted,
      encryptionVersion: input.encryptionVersion,
      senderDeviceId: input.senderDeviceId,
      encryptedEnvelopes: input.encryptedEnvelopes
        ? input.encryptedEnvelopes.map((env) => ({ ...env }))
        : null,
      clientMessageId: input.clientMessageId,
      disappearingTtlSeconds: input.disappearingTtlSeconds,
      firstReadAt: input.firstReadAt ?? null,
      readCompletedAt: input.readCompletedAt ?? null,
      isPinned: Boolean(input.isPinned),
      pinnedBy: input.pinnedBy ?? null,
      pinnedAt: input.pinnedAt ?? null,
      forwardedFromId: input.forwardedFromId ?? null,
      createdAt,
      updatedAt,
      deletedAt: input.deletedAt ?? null,
      attachment: input.attachment ? { ...input.attachment } : null,
      recipientStatuses: new Map(
        input.recipientStatuses.map((r) => [r.userId, r.status])
      ),
      statusUpdatedAt: createdAt,
      reactions: new Map(),
      starredBy: new Set(),
      enqueuedAt: Date.now(),
      estimatedBytes,
    };

    this.queue.push(record);
    this.totalQueueBytes += estimatedBytes;

    if (!this.shuttingDown && !this.activeFlushPromise && !this.retryTimer) {
      if (
        this.getTotalPendingCount() >= this.batchSize ||
        this.totalQueueBytes >= this.earlyFlushBytesThreshold
      ) {
        this.clearFlushTimer();
        void this.flush();
      } else if (wasCombinedEmpty && !this.flushTimer) {
        this.startFlushTimer(this.flushTimeoutMs);
      }
    }

    return record;
  }

  /**
   * Serializes concurrent Love (Like/Unlike) operations for the same
   * (statusId, userId) pair so coalescing and returned counts remain exact.
   */
  async runWithLoveKeyLock<T>(
    statusId: string,
    userId: string,
    runner: () => Promise<T>
  ): Promise<T> {
    const key = `${statusId}:${userId}`;
    const prev = this.loveLocks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => runner());
    this.loveLocks.set(key, next);
    try {
      return await next;
    } finally {
      if (this.loveLocks.get(key) === next) {
        this.loveLocks.delete(key);
      }
    }
  }

  markStatusDeleted(statusId: string): void {
    const now = Date.now();
    this.deletedStatusIds.set(statusId, now + 60_000);
    if (this.deletedStatusIds.size > 2_000) {
      for (const [id, expiresAt] of this.deletedStatusIds.entries()) {
        if (expiresAt <= now) {
          this.deletedStatusIds.delete(id);
        }
      }
    }
  }

  isStatusDeleted(statusId: string): boolean {
    const expiresAt = this.deletedStatusIds.get(statusId);
    if (!expiresAt) return false;
    if (expiresAt <= Date.now()) {
      this.deletedStatusIds.delete(statusId);
      return false;
    }
    return true;
  }

  reserveLoveCapacity(
    statusId: string,
    userId: string,
    options?: { operation?: InFlightSendOperation | null }
  ): QueueCapacityReservation | null {
    if (this.shuttingDown && !this.isActiveSendOperation(options?.operation)) {
      throw new AppError(
        "Server is shutting down; reaction cannot be queued",
        503,
        "SERVER_SHUTTING_DOWN"
      );
    }

    const key = `${statusId}:${userId}`;
    if (this.loveQueue.has(key)) {
      return null;
    }

    const bytes = estimateQueuedLoveBytes({ statusId, userId, reacted: true });
    return this.reserveCapacity(bytes, options);
  }

  enqueueLove(
    input: QueuedLoveInput,
    options?: {
      operation?: InFlightSendOperation | null;
      reservation?: QueueCapacityReservation | null;
    }
  ): QueuedLoveRecord {
    if (this.shuttingDown && !this.isActiveSendOperation(options?.operation)) {
      options?.reservation?.release();
      throw new AppError(
        "Server is shutting down; reaction cannot be queued",
        503,
        "SERVER_SHUTTING_DOWN"
      );
    }

    const key = `${input.statusId}:${input.userId}`;
    const existing = this.loveQueue.get(key);
    const estimatedBytes = estimateQueuedLoveBytes(input);
    const reservation = options?.reservation ?? null;

    if (existing) {
      reservation?.release();
    } else if (
      reservation &&
      !reservation.released &&
      !reservation.consumed
    ) {
      this.reservedCount = Math.max(0, this.reservedCount - 1);
      this.reservedBytes = Math.max(0, this.reservedBytes - reservation.bytes);
      reservation.consumed = true;
      if (
        this.getTotalPendingCount() + this.reservedCount >= this.maxQueueSize ||
        this.totalQueueBytes + this.reservedBytes + estimatedBytes >
          this.maxQueueBytes
      ) {
        throw new AppError(
          "Messaging queue is temporarily at capacity; please retry shortly",
          503,
          "MESSAGE_QUEUE_OVERLOADED"
        );
      }
    } else if (this.isQueueFull(estimatedBytes, 1)) {
      throw new AppError(
        "Messaging queue is temporarily at capacity; please retry shortly",
        503,
        "MESSAGE_QUEUE_OVERLOADED"
      );
    }

    const wasCombinedEmpty =
      this.queue.length === 0 && this.loveQueue.size === 0;
    const timestamp = input.updatedAt ?? this.nextMonotonicTimestamp();
    const seq = ++this.nextLoveSeq;

    let record: QueuedLoveRecord;
    if (existing) {
      existing.reacted = input.reacted;
      existing.updatedAt = timestamp;
      existing.seq = seq;
      record = existing;
    } else {
      record = {
        key,
        statusId: input.statusId,
        userId: input.userId,
        reacted: input.reacted,
        createdAt: input.createdAt ?? timestamp,
        updatedAt: timestamp,
        enqueuedAt: Date.now(),
        seq,
        estimatedBytes,
      };
      this.loveQueue.set(key, record);
      this.totalQueueBytes += estimatedBytes;
    }

    if (!this.shuttingDown && !this.activeFlushPromise && !this.retryTimer) {
      if (
        this.getTotalPendingCount() >= this.batchSize ||
        this.totalQueueBytes >= this.earlyFlushBytesThreshold
      ) {
        this.clearFlushTimer();
        void this.flush();
      } else if (wasCombinedEmpty && !this.flushTimer) {
        this.startFlushTimer(this.flushTimeoutMs);
      }
    }

    return record;
  }

  private startFlushTimer(delayMs: number): void {
    this.clearFlushTimer();
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delayMs);
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (this.shuttingDown || this.getTotalPendingCount() === 0) return;
    this.clearFlushTimer();
    this.clearRetryTimer();
    const delayMs = Math.min(
      this.retryBaseMs * 2 ** Math.max(0, this.consecutiveFailures - 1),
      this.retryMaxMs
    );
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private getOldestPendingEnqueuedAt(): number | null {
    let oldest = this.queue.length > 0 ? this.queue[0].enqueuedAt : null;
    for (const love of this.loveQueue.values()) {
      if (oldest === null || love.enqueuedAt < oldest) {
        oldest = love.enqueuedAt;
      }
    }
    return oldest;
  }

  async flush(): Promise<boolean> {
    if (this.activeFlushPromise) {
      return this.activeFlushPromise;
    }

    if (this.getTotalPendingCount() === 0) {
      this.clearFlushTimer();
      this.clearRetryTimer();
      return true;
    }

    this.clearFlushTimer();
    this.clearRetryTimer();

    const run = (async (): Promise<boolean> => {
      const loveValues = Array.from(this.loveQueue.values());
      const msgBatch: QueuedMessageRecord[] = [];
      const loveBatch: QueuedLoveRecord[] = [];
      let mi = 0;
      let li = 0;
      while (
        msgBatch.length + loveBatch.length < this.batchSize &&
        (mi < this.queue.length || li < loveValues.length)
      ) {
        const m = mi < this.queue.length ? this.queue[mi] : null;
        const l = li < loveValues.length ? loveValues[li] : null;
        if (m && (!l || m.enqueuedAt <= l.enqueuedAt)) {
          msgBatch.push(m);
          mi += 1;
        } else if (l) {
          loveBatch.push({ ...l });
          li += 1;
        }
      }

      if (msgBatch.length === 0 && loveBatch.length === 0) {
        return true;
      }

      this.flushEpoch += 1;
      this.activeBatchIds = new Set(msgBatch.map((m) => m.id));
      this.activeConversationIds = new Set(msgBatch.map((m) => m.conversationId));
      this.activeLoveBatchSeq = new Map(loveBatch.map((l) => [l.key, l.seq]));

      let succeeded = false;
      try {
        await this.persistBatch(msgBatch, loveBatch);
        // Remove only the successfully flushed messages/loves whose state hasn't
        // changed in RAM while the DB query was in flight.
        const flushedIds = this.activeBatchIds;
        if (flushedIds.size > 0) {
          this.queue = this.queue.filter((m) => !flushedIds.has(m.id));
        }
        for (const flushedLove of loveBatch) {
          const current = this.loveQueue.get(flushedLove.key);
          if (current && current.seq === flushedLove.seq) {
            this.loveQueue.delete(flushedLove.key);
          }
        }
        this.consecutiveFailures = 0;
        succeeded = true;
        return true;
      } catch (error) {
        if (isPermanentConstraintError(error)) {
          const isolated = await this.isolateAndPersistBatch(msgBatch, loveBatch);
          if (isolated.succeededIds.size > 0 || isolated.discardedIds.size > 0) {
            this.queue = this.queue.filter(
              (m) =>
                !isolated.succeededIds.has(m.id) &&
                !isolated.discardedIds.has(m.id)
            );
          }
          for (const flushedLove of isolated.resolvedLoves) {
            const current = this.loveQueue.get(flushedLove.key);
            if (current && current.seq === flushedLove.seq) {
              this.loveQueue.delete(flushedLove.key);
            }
          }
          if (isolated.discardedIds.size > 0) {
            const discardedAttachments = msgBatch
              .filter(
                (m) => isolated.discardedIds.has(m.id) && m.attachment !== null
              )
              .map((m) => m.attachment!);
            this.notifyDiscardedAttachments(discardedAttachments);
            try {
              this.onMessagesDiscarded?.(Array.from(isolated.discardedIds));
            } catch {
              // Non-fatal cleanup error
            }
          }
          if (!isolated.transientFailure) {
            this.consecutiveFailures = 0;
            succeeded = true;
            return true;
          }
        }

        this.consecutiveFailures += 1;
        console.error(
          `[MessageBatcher] Bulk flush failed (messages=${msgBatch.length}, loves=${loveBatch.length}, attempt=${this.consecutiveFailures}):`,
          error instanceof Error ? error.message : String(error)
        );
        return false;
      } finally {
        this.recalculateQueueBytes();
        this.flushEpoch += 1;
        this.activeBatchIds = new Set();
        this.activeConversationIds = new Set();
        this.activeLoveBatchSeq = new Map();
        this.activeFlushPromise = null;

        if (!this.shuttingDown && this.getTotalPendingCount() > 0) {
          if (succeeded) {
            if (
              this.getTotalPendingCount() >= this.batchSize ||
              this.totalQueueBytes >= this.earlyFlushBytesThreshold
            ) {
              void this.flush();
            } else if (!this.flushTimer && !this.retryTimer) {
              const oldest = this.getOldestPendingEnqueuedAt() ?? Date.now();
              const elapsed = Date.now() - oldest;
              const remainingMs = Math.max(0, this.flushTimeoutMs - elapsed);
              this.startFlushTimer(remainingMs);
            }
          } else {
            this.scheduleRetry();
          }
        }
      }
    })();

    this.activeFlushPromise = run;
    return run;
  }

  private async isolateAndPersistBatch(
    msgBatch: QueuedMessageRecord[],
    loveBatch: QueuedLoveRecord[]
  ): Promise<{
    succeededIds: Set<string>;
    discardedIds: Set<string>;
    resolvedLoves: QueuedLoveRecord[];
    transientFailure: boolean;
  }> {
    const succeededIds = new Set<string>();
    const discardedIds = new Set<string>();
    const resolvedLoves: QueuedLoveRecord[] = [];
    let transientFailure = false;

    for (const msg of msgBatch) {
      try {
        await this.persistBatch([msg], []);
        succeededIds.add(msg.id);
      } catch (err) {
        if (!isPermanentConstraintError(err)) {
          transientFailure = true;
          break;
        }

        const code = getPgErrorCode(err);
        const constraint = getPgErrorConstraint(err);
        const canRetryWithoutReply =
          code === "23503" &&
          msg.replyToId !== null &&
          (!constraint || constraint === "messages_reply_to_id_fkey");

        if (canRetryWithoutReply) {
          try {
            await this.persistBatch([{ ...msg, replyToId: null }], []);
            msg.replyToId = null;
            succeededIds.add(msg.id);
            continue;
          } catch (retryErr) {
            if (!isPermanentConstraintError(retryErr)) {
              transientFailure = true;
              break;
            }
          }
        }

        discardedIds.add(msg.id);
        console.error(
          `[MessageBatcher] Quarantine-discarded unpersistable message id=${msg.id} conversationId=${msg.conversationId} code=${code ?? "unknown"} constraint=${constraint ?? "unknown"}`
        );
      }
    }

    if (!transientFailure) {
      for (const love of loveBatch) {
        try {
          await this.persistBatch([], [love]);
          resolvedLoves.push(love);
        } catch (err) {
          if (!isPermanentConstraintError(err)) {
            transientFailure = true;
            break;
          }
          resolvedLoves.push(love);
          console.error(
            `[MessageBatcher] Quarantine-discarded unpersistable love key=${love.key} code=${getPgErrorCode(err) ?? "unknown"}`
          );
        }
      }
    }

    return { succeededIds, discardedIds, resolvedLoves, transientFailure };
  }

  async flushOnShutdown(
    timeoutMs: number = MESSAGE_BATCH_SHUTDOWN_TIMEOUT_MS
  ): Promise<boolean> {
    if (this.activeShutdownPromise) {
      return this.activeShutdownPromise;
    }

    this.shuttingDown = true;
    this.clearFlushTimer();
    this.clearRetryTimer();

    const deadlineMs = Math.max(100, timeoutMs);

    const shutdownRun = (async (): Promise<boolean> => {
      // Wait for registered in-flight send operations to commit/rollback and
      // enqueue before starting the 5-second queue flush budget.
      await this.waitForInFlightSendOperations();

      let timer: NodeJS.Timeout | null = null;
      let timedOut = false;

      const drain = (async (): Promise<boolean> => {
        if (this.activeFlushPromise) {
          const activeOk = await this.activeFlushPromise;
          if (!activeOk || timedOut) {
            return false;
          }
        }

        while (this.getTotalPendingCount() > 0 && !timedOut) {
          const ok = await this.flush();
          if (!ok) {
            return false;
          }
        }
        return !timedOut && this.getTotalPendingCount() === 0;
      })();

      const timeoutPromise = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          console.warn(
            `[MessageBatcher] Shutdown flush reached ${deadlineMs}ms timeout with ${this.getTotalPendingCount()} pending item(s).`
          );
          resolve(false);
        }, deadlineMs);
        timer.unref?.();
      });

      try {
        return await Promise.race([drain, timeoutPromise]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    })();

    this.activeShutdownPromise = shutdownRun;
    try {
      return await shutdownRun;
    } finally {
      if (this.activeShutdownPromise === shutdownRun) {
        this.activeShutdownPromise = null;
      }
    }
  }

  private async persistBatch(
    msgBatch: QueuedMessageRecord[],
    loveBatch: QueuedLoveRecord[] = []
  ): Promise<void> {
    if (msgBatch.length === 0 && loveBatch.length === 0) return;

    await withTransaction(async (client) => {
      if (msgBatch.length > 0) {
        const msgValues: unknown[] = [];
        const msgTuples = msgBatch.map((msg, idx) => {
        const base = idx * 22;
        msgValues.push(
          msg.id,
          msg.conversationId,
          msg.senderId,
          msg.replyToId,
          msg.content,
          msg.messageType,
          msg.expiresAt,
          msg.isEncrypted,
          msg.isEncrypted ? (msg.encryptionVersion ?? 1) : null,
          msg.isEncrypted ? msg.senderDeviceId : null,
          msg.isEncrypted && msg.encryptedEnvelopes
            ? JSON.stringify(msg.encryptedEnvelopes)
            : null,
          msg.clientMessageId,
          msg.disappearingTtlSeconds,
          msg.firstReadAt,
          msg.readCompletedAt,
          msg.isPinned,
          msg.pinnedBy,
          msg.pinnedAt,
          msg.forwardedFromId,
          msg.createdAt,
          msg.updatedAt,
          msg.deletedAt
        );
        return `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::uuid, $${base + 4}::uuid, $${base + 5}, $${base + 6}, $${base + 7}::timestamptz, $${base + 8}::boolean, $${base + 9}::integer, $${base + 10}::integer, $${base + 11}::jsonb, $${base + 12}::uuid, $${base + 13}::integer, $${base + 14}::timestamptz, $${base + 15}::timestamptz, $${base + 16}::boolean, $${base + 17}::uuid, $${base + 18}::timestamptz, $${base + 19}::uuid, $${base + 20}::timestamptz, $${base + 21}::timestamptz, $${base + 22}::timestamptz)`;
      });

      await client.query(
        `INSERT INTO messages (
           id,
           conversation_id,
           sender_id,
           reply_to_id,
           content,
           message_type,
           expires_at,
           is_encrypted,
           encryption_version,
           sender_device_id,
           encrypted_envelopes,
           client_message_id,
           disappearing_ttl_seconds,
           first_read_at,
           read_completed_at,
           is_pinned,
           pinned_by,
           pinned_at,
           forwarded_from_id,
           created_at,
           updated_at,
           deleted_at
         )
         VALUES ${msgTuples.join(", ")}
         ON CONFLICT DO NOTHING`,
        msgValues
      );

      const withAttachments = msgBatch.filter((m) => m.attachment !== null);
      if (withAttachments.length > 0) {
        const attValues: unknown[] = [];
        const attTuples = withAttachments.map((msg, idx) => {
          const att = msg.attachment!;
          const base = idx * 11;
          attValues.push(
            att.id,
            msg.id,
            msg.conversationId,
            msg.senderId,
            att.fileName,
            att.mimeType,
            att.byteSize,
            att.cloudinaryPublicId,
            att.cloudinaryUrl,
            att.cloudinaryResourceType,
            msg.createdAt
          );
          return `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::uuid, $${base + 4}::uuid, $${base + 5}::varchar, $${base + 6}::varchar, $${base + 7}::integer, NULL::bytea, $${base + 8}::text, $${base + 9}::text, $${base + 10}::varchar, $${base + 11}::timestamptz)`;
        });

        await client.query(
          `INSERT INTO message_attachments (
             id,
             message_id,
             conversation_id,
             sender_id,
             file_name,
             mime_type,
             byte_size,
             attachment_data,
             cloudinary_public_id,
             cloudinary_url,
             cloudinary_resource_type,
             created_at
           )
           SELECT v.id, v.message_id, v.conversation_id, v.sender_id, v.file_name,
                  v.mime_type, v.byte_size, v.attachment_data, v.cloudinary_public_id,
                  v.cloudinary_url, v.cloudinary_resource_type, v.created_at
           FROM (VALUES ${attTuples.join(", ")}) AS v(
             id, message_id, conversation_id, sender_id, file_name, mime_type,
             byte_size, attachment_data, cloudinary_public_id, cloudinary_url,
             cloudinary_resource_type, created_at
           )
           WHERE EXISTS (SELECT 1 FROM messages m WHERE m.id = v.message_id)
           ON CONFLICT (message_id) DO NOTHING`,
          attValues
        );
      }

      const statusMsgIds: string[] = [];
      const statusUserIds: string[] = [];
      const statusValues: MessageStatusType[] = [];
      const statusUpdatedAts: Date[] = [];

      for (const msg of msgBatch) {
        for (const [userId, status] of msg.recipientStatuses.entries()) {
          statusMsgIds.push(msg.id);
          statusUserIds.push(userId);
          statusValues.push(status);
          statusUpdatedAts.push(msg.statusUpdatedAt);
        }
      }

      if (statusMsgIds.length > 0) {
        await client.query(
          `INSERT INTO message_statuses (message_id, user_id, status, updated_at)
           SELECT t.message_id, t.user_id, t.status, t.updated_at
           FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::timestamptz[])
             AS t(message_id, user_id, status, updated_at)
           WHERE EXISTS (SELECT 1 FROM messages m WHERE m.id = t.message_id)
           ON CONFLICT (message_id, user_id) DO UPDATE
           SET status = CASE
                 WHEN message_statuses.status = 'read' OR EXCLUDED.status = 'read' THEN 'read'
                 WHEN message_statuses.status = 'delivered' OR EXCLUDED.status = 'delivered' THEN 'delivered'
                 ELSE 'sent'
               END,
               updated_at = GREATEST(message_statuses.updated_at, EXCLUDED.updated_at)`,
          [statusMsgIds, statusUserIds, statusValues, statusUpdatedAts]
        );
      }

      const reactionEntries: Array<{ messageId: string; userId: string; emoji: string }> = [];
      const starEntries: Array<{ userId: string; messageId: string }> = [];
      for (const msg of msgBatch) {
        for (const [uid, emoji] of msg.reactions.entries()) {
          reactionEntries.push({ messageId: msg.id, userId: uid, emoji });
        }
        for (const uid of msg.starredBy.values()) {
          starEntries.push({ userId: uid, messageId: msg.id });
        }
      }

      if (reactionEntries.length > 0) {
        const reactValues: unknown[] = [];
        const reactTuples = reactionEntries.map((r, idx) => {
          const base = idx * 3;
          reactValues.push(r.messageId, r.userId, r.emoji);
          return `($${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::varchar)`;
        });
        await client.query(
          `INSERT INTO message_reactions (message_id, user_id, emoji)
           SELECT v.message_id, v.user_id, v.emoji
           FROM (VALUES ${reactTuples.join(", ")}) AS v(message_id, user_id, emoji)
           WHERE EXISTS (SELECT 1 FROM messages m WHERE m.id = v.message_id)
           ON CONFLICT (message_id, user_id, emoji) DO NOTHING`,
          reactValues
        );
      }

      if (starEntries.length > 0) {
        const starValues: unknown[] = [];
        const starTuples = starEntries.map((s, idx) => {
          const base = idx * 2;
          starValues.push(s.userId, s.messageId);
          return `($${base + 1}::uuid, $${base + 2}::uuid)`;
        });
        await client.query(
          `INSERT INTO starred_messages (user_id, message_id)
           SELECT v.user_id, v.message_id
           FROM (VALUES ${starTuples.join(", ")}) AS v(user_id, message_id)
           WHERE EXISTS (SELECT 1 FROM messages m WHERE m.id = v.message_id)
           ON CONFLICT (user_id, message_id) DO NOTHING`,
          starValues
        );
      }
      }

      if (loveBatch.length > 0) {
        const likes = loveBatch.filter((l) => l.reacted);
        const unlikes = loveBatch.filter((l) => !l.reacted);

        if (unlikes.length > 0) {
          await client.query(
            `DELETE FROM status_reactions sr
             USING unnest($1::uuid[], $2::uuid[]) AS v(status_id, user_id)
             WHERE sr.status_id = v.status_id
               AND sr.user_id = v.user_id`,
            [unlikes.map((u) => u.statusId), unlikes.map((u) => u.userId)]
          );
        }

        if (likes.length > 0) {
          await client.query(
            `INSERT INTO status_reactions (status_id, user_id, reaction, created_at)
             SELECT v.status_id, v.user_id, 'love', v.created_at
             FROM unnest($1::uuid[], $2::uuid[], $3::timestamptz[])
               AS v(status_id, user_id, created_at)
             WHERE EXISTS (
               SELECT 1 FROM user_statuses s
               WHERE s.id = v.status_id AND s.deleted_at IS NULL
             )
             AND EXISTS (
               SELECT 1 FROM users u WHERE u.id = v.user_id
             )
             ON CONFLICT (status_id, user_id) DO NOTHING`,
            [
              likes.map((l) => l.statusId),
              likes.map((l) => l.userId),
              likes.map((l) => l.createdAt),
            ]
          );
        }
      }
    });
  }

  getPendingLoveForStatus(statusId: string): QueuedLoveRecord[] {
    if (this.loveQueue.size === 0) return [];
    const items: QueuedLoveRecord[] = [];
    for (const love of this.loveQueue.values()) {
      if (love.statusId === statusId) {
        items.push(love);
      }
    }
    return items;
  }

  getPendingLoveForStatusIds(statusIds: string[]): QueuedLoveRecord[] {
    if (this.loveQueue.size === 0 || statusIds.length === 0) return [];
    const wanted = new Set(statusIds);
    const items: QueuedLoveRecord[] = [];
    for (const love of this.loveQueue.values()) {
      if (wanted.has(love.statusId)) {
        items.push(love);
      }
    }
    return items;
  }

  removeLoveForStatus(statusId: string): number {
    if (this.loveQueue.size === 0) return 0;
    let removed = 0;
    for (const [key, love] of this.loveQueue.entries()) {
      if (
        love.statusId === statusId &&
        this.activeLoveBatchSeq.get(key) !== love.seq
      ) {
        this.loveQueue.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) {
      this.recalculateQueueBytes();
      if (this.getTotalPendingCount() === 0) {
        this.clearFlushTimer();
        this.clearRetryTimer();
      }
    }
    return removed;
  }

  findByClientMessageId(
    conversationId: string,
    senderId: string,
    clientMessageId: string
  ): QueuedMessageRecord | null {
    for (const msg of this.queue) {
      if (
        msg.conversationId === conversationId &&
        msg.senderId === senderId &&
        msg.clientMessageId === clientMessageId
      ) {
        return msg;
      }
    }
    return null;
  }

  getById(messageId: string): QueuedMessageRecord | null {
    for (const msg of this.queue) {
      if (msg.id === messageId) return msg;
    }
    return null;
  }

  getByAttachmentId(attachmentId: string): QueuedMessageRecord | null {
    for (const msg of this.queue) {
      if (msg.attachment?.id === attachmentId) return msg;
    }
    return null;
  }

  hasMessageInConversation(messageId: string, conversationId: string): boolean {
    for (const msg of this.queue) {
      if (msg.id === messageId && msg.conversationId === conversationId) {
        return true;
      }
    }
    return false;
  }

  getForConversation(conversationId: string): QueuedMessageRecord[] {
    return this.queue.filter((m) => m.conversationId === conversationId);
  }

  getQueuedMessageIdsForConversation(conversationId: string): string[] {
    return this.queue
      .filter((m) => m.conversationId === conversationId)
      .map((m) => m.id);
  }

  getQueuedPendingDeliveryIds(userId: string): string[] {
    return this.queue
      .filter((m) => m.recipientStatuses.get(userId) === "sent")
      .map((m) => m.id);
  }

  getQueuedConversationIdsForUser(userId: string): string[] {
    const ids = new Set<string>();
    for (const msg of this.queue) {
      if (msg.senderId === userId || msg.recipientStatuses.has(userId)) {
        ids.add(msg.conversationId);
      }
    }
    return Array.from(ids);
  }

  getQueuedForUserInConversations(
    userId: string
  ): Map<string, QueuedMessageRecord[]> {
    const byConv = new Map<string, QueuedMessageRecord[]>();
    for (const msg of this.queue) {
      if (msg.senderId === userId || msg.recipientStatuses.has(userId)) {
        const list = byConv.get(msg.conversationId) ?? [];
        list.push(msg);
        byConv.set(msg.conversationId, list);
      }
    }
    return byConv;
  }

  getStarredForUser(userId: string): QueuedMessageRecord[] {
    const nowMs = this.nowAligned().getTime();
    return this.queue.filter(
      (m) =>
        m.starredBy.has(userId) &&
        !m.deletedAt &&
        (!m.expiresAt || m.expiresAt.getTime() > nowMs)
    );
  }

  clearReplyToReferences(expiredIds: string[]): void {
    if (expiredIds.length === 0) return;
    const expiredSet = new Set(expiredIds);
    let changed = false;
    for (const msg of this.queue) {
      if (msg.replyToId && expiredSet.has(msg.replyToId) && !this.activeBatchIds.has(msg.id)) {
        msg.replyToId = null;
        changed = true;
      }
    }
    if (changed) {
      this.recalculateQueueBytes();
    }
  }

  markPendingDelivered(
    userId: string
  ): Array<{ messageId: string; conversationId: string }> {
    const updated: Array<{ messageId: string; conversationId: string }> = [];
    const now = this.nowAligned();
    for (const msg of this.queue) {
      if (this.activeBatchIds.has(msg.id)) continue;
      if (msg.recipientStatuses.get(userId) === "sent") {
        msg.recipientStatuses.set(userId, "delivered");
        msg.statusUpdatedAt = now;
        updated.push({ messageId: msg.id, conversationId: msg.conversationId });
      }
    }
    return updated;
  }

  markConversationRead(
    conversationId: string,
    userId: string
  ): {
    updatedIds: string[];
    fullyReadIds: string[];
    deliveredIds: string[];
    expirations: Array<{ messageId: string; expiresAt: string | null }>;
  } {
    const updatedIds: string[] = [];
    const fullyReadIds: string[] = [];
    const deliveredIds: string[] = [];
    const expirations: Array<{ messageId: string; expiresAt: string | null }> = [];
    const now = this.nowAligned();

    for (const msg of this.queue) {
      if (msg.conversationId !== conversationId) continue;
      if (this.activeBatchIds.has(msg.id)) continue;

      const currentStatus = msg.recipientStatuses.get(userId);
      if (currentStatus && currentStatus !== "read") {
        msg.recipientStatuses.set(userId, "read");
        msg.statusUpdatedAt = now;
        updatedIds.push(msg.id);

        if (msg.disappearingTtlSeconds && msg.senderId !== userId) {
          if (!msg.firstReadAt) {
            msg.firstReadAt = now;
          }
          if (!msg.readCompletedAt) {
            const agg = computeAggregatedStatus(msg.recipientStatuses);
            if (agg === "read") {
              msg.readCompletedAt = now;
              msg.expiresAt = new Date(
                now.getTime() + msg.disappearingTtlSeconds * 1000
              );
              expirations.push({
                messageId: msg.id,
                expiresAt: msg.expiresAt.toISOString(),
              });
            }
          }
        }

        const agg = computeAggregatedStatus(msg.recipientStatuses);
        if (agg === "read") {
          fullyReadIds.push(msg.id);
        } else if (agg === "delivered") {
          deliveredIds.push(msg.id);
        }
      }
    }

    return { updatedIds, fullyReadIds, deliveredIds, expirations };
  }

  removeQueuedMessage(messageId: string): QueuedMessageRecord | null {
    if (this.activeBatchIds.has(messageId)) {
      return null;
    }
    const index = this.queue.findIndex((m) => m.id === messageId);
    if (index === -1) {
      return null;
    }
    const [removed] = this.queue.splice(index, 1);
    this.clearReplyToReferences([messageId]);
    this.recalculateQueueBytes();
    if (this.queue.length === 0) {
      this.clearFlushTimer();
      this.clearRetryTimer();
    }
    return removed;
  }

  registerAttachmentDiscardHandler(
    handler: (attachment: QueuedAttachmentRecord) => void
  ): void {
    this.attachmentDiscardHandlers.add(handler);
  }

  private notifyDiscardedAttachments(
    attachments: QueuedAttachmentRecord[]
  ): void {
    if (attachments.length === 0) return;
    for (const att of attachments) {
      for (const handler of this.attachmentDiscardHandlers) {
        try {
          handler(att);
        } catch {
          // Non-fatal cleanup error
        }
      }
    }
  }

  isConversationDeleted(conversationId: string): boolean {
    const expiry = this.deletedConversationIds.get(conversationId);
    if (expiry === undefined) return false;
    if (expiry <= Date.now()) {
      this.deletedConversationIds.delete(conversationId);
      return false;
    }
    return true;
  }

  markConversationDeleted(
    conversationId: string
  ): QueuedAttachmentRecord[] {
    const now = Date.now();
    for (const [id, exp] of this.deletedConversationIds.entries()) {
      if (exp <= now) {
        this.deletedConversationIds.delete(id);
      }
    }
    this.deletedConversationIds.set(conversationId, now + 10 * 60 * 1000);
    return this.removeConversationMessagesWithAssets(conversationId).attachments;
  }

  removeConversationMessagesWithAssets(conversationId: string): {
    removedIds: string[];
    attachments: QueuedAttachmentRecord[];
  } {
    const removedIds: string[] = [];
    const attachments: QueuedAttachmentRecord[] = [];
    this.queue = this.queue.filter((m) => {
      if (m.conversationId === conversationId && !this.activeBatchIds.has(m.id)) {
        removedIds.push(m.id);
        if (m.attachment) {
          attachments.push(m.attachment);
        }
        return false;
      }
      return true;
    });
    if (this.queue.length === 0) {
      this.clearFlushTimer();
      this.clearRetryTimer();
    }
    if (removedIds.length > 0) {
      this.clearReplyToReferences(removedIds);
      this.recalculateQueueBytes();
      try {
        this.onMessagesDiscarded?.(removedIds);
      } catch {
        // Non-fatal cleanup error
      }
    }
    return { removedIds, attachments };
  }

  removeConversationMessages(conversationId: string): string[] {
    return this.removeConversationMessagesWithAssets(conversationId).removedIds;
  }

  deleteExpiredMessages(limit = 200): Array<{
    messageId: string;
    conversationId: string;
    cloudinaryPublicId: string | null;
    cloudinaryResourceType: string | null;
  }> {
    const nowMs = this.nowAligned().getTime();
    const expired: Array<{
      messageId: string;
      conversationId: string;
      cloudinaryPublicId: string | null;
      cloudinaryResourceType: string | null;
    }> = [];
    const expiredIds = new Set<string>();

    for (const msg of this.queue) {
      if (expired.length >= limit) break;
      if (this.activeBatchIds.has(msg.id)) continue;
      if (msg.deletedAt) continue;
      if (msg.expiresAt && msg.expiresAt.getTime() <= nowMs) {
        expiredIds.add(msg.id);
        expired.push({
          messageId: msg.id,
          conversationId: msg.conversationId,
          cloudinaryPublicId: msg.attachment?.cloudinaryPublicId ?? null,
          cloudinaryResourceType: msg.attachment?.cloudinaryResourceType ?? null,
        });
      }
    }

    if (expiredIds.size > 0) {
      this.queue = this.queue.filter((m) => !expiredIds.has(m.id));
      this.clearReplyToReferences(Array.from(expiredIds));
      this.recalculateQueueBytes();
      if (this.queue.length === 0) {
        this.clearFlushTimer();
        this.clearRetryTimer();
      }
    }

    return expired;
  }

  clearUserHistoryInConversation(conversationId: string, userId: string): void {
    let changed = false;
    for (const msg of this.queue) {
      if (msg.conversationId === conversationId && !this.activeBatchIds.has(mId(msg))) {
        if (msg.recipientStatuses.delete(userId)) {
          changed = true;
        }
      }
    }
    if (changed) {
      this.recalculateQueueBytes();
    }
  }

  /**
   * Resets all in-memory state and cancels timers. Intended for test isolation.
   */
  resetForTests(): void {
    this.clearFlushTimer();
    this.clearRetryTimer();
    this.queue = [];
    this.loveQueue.clear();
    this.totalQueueBytes = 0;
    this.reservedCount = 0;
    this.reservedBytes = 0;
    this.activeFlushPromise = null;
    this.activeShutdownPromise = null;
    this.activeBatchIds = new Set();
    this.activeConversationIds = new Set();
    this.activeLoveBatchSeq.clear();
    this.activeSendOperations.clear();
    if (this.sendIdleWaiters.length > 0) {
      const waiters = this.sendIdleWaiters;
      this.sendIdleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
    this.inFlightClientMessages.clear();
    this.loveLocks.clear();
    this.deletedStatusIds.clear();
    this.deletedConversationIds.clear();
    this.nextLoveSeq = 0;
    this.consecutiveFailures = 0;
    this.shuttingDown = false;
    this.lastTimestampMs = 0;
    this.dbClockOffsetMs = 0;
    this.flushEpoch = 0;
  }
}

function mId(msg: QueuedMessageRecord): string {
  return msg.id;
}

export const messageBatcher = new GlobalMessageBatcher();

export async function flushMessageBatch(): Promise<boolean> {
  return messageBatcher.flush();
}

export async function flushMessageBatchOnShutdown(
  timeoutMs: number = MESSAGE_BATCH_SHUTDOWN_TIMEOUT_MS
): Promise<boolean> {
  return messageBatcher.flushOnShutdown(timeoutMs);
}

export function beginMessageBatchShutdown(): void {
  messageBatcher.beginShutdown();
}
