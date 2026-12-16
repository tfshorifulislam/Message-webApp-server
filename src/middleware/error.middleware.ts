import { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import config from "../config";
import { AppError } from "../utils/app-error";

interface PostgresErrorLike {
  code?: string;
  constraint?: string;
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new AppError(`Route not found: ${req.method} ${req.originalUrl}`, 404, "NOT_FOUND"));
}

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    if (err.headers) {
      for (const [key, value] of Object.entries(err.headers)) {
        res.setHeader(key, value);
      }
    }
    res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    const firstIssueMessage = err.issues[0]?.message;
    res.status(400).json({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: firstIssueMessage || "Invalid request data",
        details: err.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
    });
    return;
  }

  // body-parser (express.raw/json) rejects oversized bodies with
  // `entity.too.large` (status 413); surface that as JSON instead of a
  // masked 500, so upload clients can show a meaningful message.
  const bodyParserError = err as { type?: string; status?: number };
  if (bodyParserError?.type === "entity.too.large" || bodyParserError?.status === 413) {
    res.status(413).json({
      success: false,
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request payload exceeds the maximum allowed size",
      },
    });
    return;
  }

  const pgError = err as PostgresErrorLike;
  if (pgError && typeof pgError.code === "string") {
    if (pgError.code === "22P02") {
      res.status(400).json({
        success: false,
        error: {
          code: "INVALID_ID",
          message: "Invalid identifier format",
        },
      });
      return;
    }

    if (pgError.code === "23505") {
      res.status(409).json({
        success: false,
        error: {
          code: "DUPLICATE_RECORD",
          message: "A record with this value already exists",
        },
      });
      return;
    }

    if (pgError.code === "23503") {
      res.status(400).json({
        success: false,
        error: {
          code: "FOREIGN_KEY_VIOLATION",
          message: "Referenced resource does not exist",
        },
      });
      return;
    }
  }

  console.error("Unhandled server error:", err);

  res.status(500).json({
    success: false,
    error: {
      code: "INTERNAL_ERROR",
      message: config.isProduction
        ? "An unexpected error occurred"
        : err instanceof Error
          ? err.message
          : "An unexpected error occurred",
    },
  });
}
