import crypto from "crypto";
import { PoolClient } from "pg";

export function normalizeUsername(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 30);
}

export async function generateUniqueUsername(
  client: PoolClient,
  email: string,
  name: string
): Promise<string> {
  const emailPrefix = email.split("@")[0] || "";
  const base =
    normalizeUsername(emailPrefix) ||
    normalizeUsername(name) ||
    `user_${crypto.randomBytes(3).toString("hex")}`;

  const candidateBase = base.length >= 3 ? base : `${base}_user`;

  const existing = await client.query<{ username: string }>(
    "SELECT username FROM users WHERE LOWER(username) = LOWER($1)",
    [candidateBase]
  );

  if (!existing.rowCount || existing.rowCount === 0) {
    return candidateBase;
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = crypto.randomInt(100, 9999);
    const candidate = `${candidateBase.slice(0, 24)}_${suffix}`;
    const check = await client.query<{ username: string }>(
      "SELECT username FROM users WHERE LOWER(username) = LOWER($1)",
      [candidate]
    );
    if (!check.rowCount || check.rowCount === 0) {
      return candidate;
    }
  }

  return `user_${crypto.randomBytes(4).toString("hex")}`;
}
