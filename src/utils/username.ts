import crypto from "crypto";
import { PoolClient } from "pg";

export const USERNAME_PREFIX = "beesky.";
export const USERNAME_SUFFIX_REGEX = /^[a-z0-9_]{3,30}$/;
export const FULL_USERNAME_REGEX = /^beesky\.[a-z0-9_]{3,30}$/;

export function normalizeUsernameSuffix(input: string): string {
  const cleaned = input.trim().toLowerCase().replace(/^@+/, "");
  const withoutPrefix = cleaned.startsWith(USERNAME_PREFIX)
    ? cleaned.slice(USERNAME_PREFIX.length)
    : cleaned;
  return withoutPrefix
    .replace(/[^a-z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 30);
}

export function normalizeUsername(input: string): string {
  const suffix = normalizeUsernameSuffix(input);
  return suffix ? `${USERNAME_PREFIX}${suffix}` : "";
}

export async function generateUniqueUsername(
  client: PoolClient,
  email: string,
  name: string
): Promise<string> {
  const emailPrefix = email.split("@")[0] || "";
  const baseSuffix =
    normalizeUsernameSuffix(emailPrefix) ||
    normalizeUsernameSuffix(name) ||
    `user_${crypto.randomBytes(3).toString("hex")}`;

  const suffixBase = baseSuffix.length >= 3 ? baseSuffix : `${baseSuffix}_user`;
  const candidateBase = `${USERNAME_PREFIX}${suffixBase.slice(0, 30)}`;

  const existing = await client.query<{ username: string }>(
    "SELECT username FROM users WHERE LOWER(username) = LOWER($1)",
    [candidateBase]
  );

  if (!existing.rowCount || existing.rowCount === 0) {
    return candidateBase;
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    const suffix = crypto.randomInt(100, 9999);
    const candidate = `${USERNAME_PREFIX}${suffixBase.slice(0, 24)}_${suffix}`;
    const check = await client.query<{ username: string }>(
      "SELECT username FROM users WHERE LOWER(username) = LOWER($1)",
      [candidate]
    );
    if (!check.rowCount || check.rowCount === 0) {
      return candidate;
    }
  }

  return `${USERNAME_PREFIX}user_${crypto.randomBytes(4).toString("hex")}`;
}
