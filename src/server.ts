import http from "http";
import app from "./app";
import config from "./config";
import { closeDatabasePool, logDatabaseConfig, testDatabaseConnection } from "./config/database";
import { ensureDatabaseInitialized, verifyDatabaseSchema } from "./database/init";
import {
  cleanupStaleCallsOnStartup,
  clearAllActiveCallSessions,
} from "./modules/calls/calls.service";
import { clearAllActiveGroupCallSessions } from "./modules/calls/group-calls.service";
import {
  startDisappearingCleanupJob,
  stopDisappearingCleanupJob,
} from "./modules/messages/disappearing-cleanup";
import {
  beginMessageBatchShutdown,
  flushMessageBatchOnShutdown,
  MESSAGE_BATCH_SHUTDOWN_TIMEOUT_MS,
} from "./modules/messages/message-batcher";
import {
  startRateLimitCleanupJob,
  stopRateLimitCleanupJob,
} from "./middleware/postgres-rate-limit.store";
import {
  startPushDeliveryWorker,
  stopPushDeliveryWorker,
} from "./modules/notifications/push.service";
import { initializeSocketServer } from "./sockets";
import { clearAllOnlineUsers } from "./sockets/presence";

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function startServer(): Promise<void> {
  logDatabaseConfig();
  await testDatabaseConnection();
  console.log("Connected to PostgreSQL database.");

  if (process.env.RUN_DB_INIT_ON_STARTUP === "true") {
    await ensureDatabaseInitialized();
  } else {
    await verifyDatabaseSchema();
  }

  const cleanedStaleCalls = await cleanupStaleCallsOnStartup();
  if (cleanedStaleCalls > 0) {
    console.info(`[Calls] Cleaned up ${cleanedStaleCalls} stale call(s) on startup.`);
  }

  const httpServer = http.createServer(app);
  const io = initializeSocketServer(httpServer);
  startDisappearingCleanupJob();
  startRateLimitCleanupJob();
  startPushDeliveryWorker();

  httpServer.listen(config.port, () => {
    console.log(`QMeet server listening on ${config.backendUrl} (port ${config.port})`);
  });

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal: string): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = (async () => {
      console.log(`Received ${signal}. Shutting down gracefully...`);
      const forceTimer = setTimeout(() => {
        console.error("Graceful shutdown timed out; forcing exit.");
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      forceTimer.unref?.();

      let exitCode = 0;
      try {
        beginMessageBatchShutdown();
        stopDisappearingCleanupJob();
        stopRateLimitCleanupJob();
        stopPushDeliveryWorker();
        clearAllActiveCallSessions();
        clearAllActiveGroupCallSessions();
        clearAllOnlineUsers();

        io.disconnectSockets(true);
        await new Promise<void>((resolve) => {
          io.close(() => resolve());
        });

        await new Promise<void>((resolve, reject) => {
          httpServer.close((err) => {
            if (err) reject(err);
            else resolve();
          });
          httpServer.closeAllConnections?.();
        });

        const flushed = await flushMessageBatchOnShutdown(
          MESSAGE_BATCH_SHUTDOWN_TIMEOUT_MS
        );
        if (!flushed) {
          console.warn(
            "[MessageBatcher] Graceful shutdown flush did not complete cleanly; pending in-memory messages may be lost."
          );
        }

        await closeDatabasePool();
      } catch (error) {
        console.error("Error during graceful shutdown:", error);
        exitCode = 1;
      } finally {
        clearTimeout(forceTimer);
        process.exit(exitCode);
      }
    })();

    return shutdownPromise;
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

startServer().catch(async (error) => {
  console.error("Failed to start server:", error);
  await closeDatabasePool();
  process.exit(1);
});
