import { NextFunction, Request, Response } from "express";
import { query } from "../config/database";
import { getAuthenticatedUser } from "../types/auth";
import { AppError } from "../utils/app-error";

/**
 * App-level admin authorization. There was previously no admin concept
 * for users (only conversation participant roles); `users.role` was
 * added in migration 023. Use after `authenticate`.
 */
export async function isAdminUser(userId: string): Promise<boolean> {
  const res = await query<{ role: string }>(
    "SELECT role FROM users WHERE id = $1",
    [userId]
  );
  return res.rows[0]?.role === "admin";
}

export async function requireAdmin(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const user = getAuthenticatedUser(req);
    if (!(await isAdminUser(user.id))) {
      throw new AppError("Admin access required", 403, "FORBIDDEN");
    }
    next();
  } catch (error) {
    next(error);
  }
}
