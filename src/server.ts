import http from "http";
import app from "./app";
import config from "./config";
import { closeDatabasePool, testDatabaseConnection } from "./config/database";
import { ensureDatabaseInitialized } from "./database/init";
import {
  startDisappearingCleanupJob,
  stopDisappearingCleanupJob,
} from "./modules/messages/disappearing-cleanup";
import { initializeSocketServer } from "./sockets";

async function startServer(): Promise<void> {
  await testDatabaseConnection();
  console.log("Connected to PostgreSQL database.");

  await ensureDatabaseInitialized();

  const httpServer = http.createServer(app);
  const io = initializeSocketServer(httpServer);
  startDisappearingCleanupJob();

  httpServer.listen(config.port, () => {
    console.log(`Callink server listening on ${config.backendUrl} (port ${config.port})`);
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}. Shutting down gracefully...`);
    stopDisappearingCleanupJob();
    io.close();
    httpServer.close(async () => {
      await closeDatabasePool();
      process.exit(0);
    });
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

startServer().catch(async (error) => {
  console.error("Failed to start server:", error);
  await closeDatabasePool();
  process.exit(1);
});
