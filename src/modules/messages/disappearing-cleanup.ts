import { getSocketIO } from "../../sockets/io";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import {
  deleteExpiredMessages,
  destroyExpiredMessageAssets,
} from "./messages.service";

/**
 * Background sweeper for read-triggered disappearing messages.
 * Runs every DISAPPEARING_CLEANUP_INTERVAL_MS (default 10m, never
 * below 5s), deletes one batch of due messages per tick, destroys
 * their Cloudinary objects best-effort, and notifies connected
 * participants with `message:expired` (ids only — no content).
 * Offline participants are covered because history APIs filter
 * `expires_at > NOW()` and expired rows are gone on next load.
 * Overlapping ticks are skipped; deletion itself is idempotent and
 * SKIP LOCKED, so multiple server processes can sweep safely.
 */

export const DISAPPEARING_CLEANUP_DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const BATCH_LIMIT = 200;

function cleanupIntervalMs(): number {
  const raw = Number.parseInt(
    process.env.DISAPPEARING_CLEANUP_INTERVAL_MS ?? "",
    10
  );
  if (!Number.isFinite(raw)) return DISAPPEARING_CLEANUP_DEFAULT_INTERVAL_MS;
  return Math.max(5000, raw);
}

let timer: NodeJS.Timeout | null = null;
let running = false;

export async function runDisappearingCleanupOnce(): Promise<number> {
  if (running) return 0;
  running = true;
  try {
    const expired = await deleteExpiredMessages(BATCH_LIMIT);
    if (expired.length === 0) return 0;

    void destroyExpiredMessageAssets(expired);

    const io = getSocketIO();
    if (io) {
      const byConversation = new Map<string, string[]>();
      for (const item of expired) {
        const ids = byConversation.get(item.conversationId) ?? [];
        ids.push(item.messageId);
        byConversation.set(item.conversationId, ids);
      }
      for (const [conversationId, messageIds] of byConversation) {
        io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.MESSAGE_EXPIRED, {
          conversationId,
          messageIds,
        });
      }
    }

    return expired.length;
  } finally {
    running = false;
  }
}

export function startDisappearingCleanupJob(): void {
  if (timer) return;
  const intervalMs = cleanupIntervalMs();
  timer = setInterval(() => {
    runDisappearingCleanupOnce().catch((error) => {
      console.error("Disappearing message cleanup failed:", error);
    });
  }, intervalMs);
  timer.unref?.();
  // Sweep once at startup so expirations during downtime are removed.
  void runDisappearingCleanupOnce().catch((error) => {
    console.error("Disappearing message cleanup failed:", error);
  });
  console.log(
    `Disappearing message cleanup scheduled every ${intervalMs}ms (batch ${BATCH_LIMIT})`
  );
}

export function stopDisappearingCleanupJob(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
