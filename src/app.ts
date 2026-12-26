import cookieParser from "cookie-parser";
import cors from "cors";
import express, { Application } from "express";
import helmet from "helmet";
import config from "./config";
import { testDatabaseConnection } from "./config/database";
import { verifyCsrf } from "./middleware/csrf.middleware";
import { errorHandler, notFoundHandler } from "./middleware/error.middleware";
import { apiRateLimiter } from "./middleware/rate-limit.middleware";
import apiRouter from "./routes";

export function createApp(): Application {
  const app = express();

  app.set("trust proxy", 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    })
  );
  app.use(
    cors({
      origin: config.frontendUrl,
      credentials: true,
      methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "x-csrf-token", "x-e2ee-device-id", "Range", "If-Range"],
      exposedHeaders: [
        "Content-Range",
        "Accept-Ranges",
        "Content-Length",
        "Retry-After",
        "RateLimit-Limit",
        "RateLimit-Remaining",
        "RateLimit-Reset",
        "X-Mutual-Weekly-RateLimit-Limit",
        "X-Mutual-Weekly-RateLimit-Remaining",
        "X-Mutual-Weekly-RateLimit-Reset",
      ],
    })
  );

  app.use(express.json({ limit: "100kb" }));
  app.use(express.urlencoded({ extended: true, limit: "100kb" }));
  app.use(cookieParser());

  app.get("/health", async (_req, res, next) => {
    try {
      await testDatabaseConnection();
      res.status(200).json({
        success: true,
        status: "ok",
        database: "connected",
      });
    } catch (error) {
      next(error);
    }
  });

  app.use("/api", apiRateLimiter, verifyCsrf, apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

const app = createApp();
export default app;
