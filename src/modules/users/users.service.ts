import { query, withTransaction } from "../../config/database";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import {
  getBlockedStatusMapForUser,
  getRelationshipBetweenUsers,
} from "../relationships/relationships.queries";
import { computePostEditQuota } from "../statuses/statuses.types";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import {
  OwnUserProfile,
  PublicUser,
  UpdateProfileInput,
  UserPrivacySettings,
} from "./users.types";

export const DEFAULT_USER_SETTINGS: UserPrivacySettings = {
  showLastSeen: true,
  showOnlineStatus: true,
  showReadReceipts: true,
  soundsEnabled: true,
  desktopNotifications: true,
  previewText: true,
  spaceOnboardingCompleted: false,
};

function normalizeUserSettings(raw: unknown): UserPrivacySettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_USER_SETTINGS };
  const obj = raw as Record<string, unknown>;
  return {
    showLastSeen:
      typeof obj.showLastSeen === "boolean"
        ? obj.showLastSeen
        : DEFAULT_USER_SETTINGS.showLastSeen,
    showOnlineStatus:
      typeof obj.showOnlineStatus === "boolean"
        ? obj.showOnlineStatus
        : DEFAULT_USER_SETTINGS.showOnlineStatus,
    showReadReceipts:
      typeof obj.showReadReceipts === "boolean"
        ? obj.showReadReceipts
        : DEFAULT_USER_SETTINGS.showReadReceipts,
    soundsEnabled:
      typeof obj.soundsEnabled === "boolean"
        ? obj.soundsEnabled
        : DEFAULT_USER_SETTINGS.soundsEnabled,
    desktopNotifications:
      typeof obj.desktopNotifications === "boolean"
        ? obj.desktopNotifications
        : DEFAULT_USER_SETTINGS.desktopNotifications,
    previewText:
      typeof obj.previewText === "boolean"
        ? obj.previewText
        : DEFAULT_USER_SETTINGS.previewText,
    spaceOnboardingCompleted:
      typeof obj.spaceOnboardingCompleted === "boolean"
        ? obj.spaceOnboardingCompleted
        : DEFAULT_USER_SETTINGS.spaceOnboardingCompleted,
  };
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  privacy_settings?: unknown;
  post_edit_date?: string | null;
  post_edit_count?: number | null;
  today_dhaka?: string;
  name_updated_at?: Date | null;
  username_updated_at?: Date | null;
  db_now?: Date;
  is_verified: boolean;
  verified_until: Date | null;
  followers_count?: number;
  following_count?: number;
  last_seen: Date;
  created_at: Date;
}

const NAME_UPDATE_COOLDOWN_DAYS = 7;
const USERNAME_UPDATE_COOLDOWN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function computeNextUpdateAt(
  lastUpdatedAt: Date | null | undefined,
  cooldownDays: number,
  now: Date
): string | null {
  if (!lastUpdatedAt) return null;
  const nextMs = new Date(lastUpdatedAt).getTime() + cooldownDays * DAY_MS;
  if (now.getTime() >= nextMs) return null;
  return new Date(nextMs).toISOString();
}

function assertFieldCooldown(
  field: "name" | "username",
  lastUpdatedAt: Date | null | undefined,
  cooldownDays: number,
  now: Date
): void {
  const nextEligibleAt = computeNextUpdateAt(lastUpdatedAt, cooldownDays, now);
  if (!nextEligibleAt) return;

  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((new Date(nextEligibleAt).getTime() - now.getTime()) / 1000)
  );
  const label = field === "username" ? "Username" : "Name";
  const code =
    field === "username" ? "USERNAME_UPDATE_COOLDOWN" : "NAME_UPDATE_COOLDOWN";

  throw new AppError(
    `${label} can only be changed once every ${cooldownDays} days. You can update it again after ${nextEligibleAt}.`,
    429,
    code,
    {
      field,
      cooldownDays,
      lastUpdatedAt: new Date(lastUpdatedAt!).toISOString(),
      nextEligibleAt,
      retryAfterSeconds,
    },
    {
      "Retry-After": String(retryAfterSeconds),
    }
  );
}

function mapPublicUser(
  row: UserRow,
  blockState?: { blockedBy: string | null },
  currentUserId?: string
): PublicUser {
  const isBlocked = Boolean(blockState);
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    isVerified: isVerifiedUntilActive(row.verified_until, row.is_verified),
    verifiedUntil: verifiedUntilToIso(row.verified_until),
    online: isBlocked ? false : isUserOnline(row.id),
    lastSeen: isBlocked ? null : row.last_seen.toISOString(),
    ...(isBlocked
      ? {
          isBlocked: true,
          blockedByMe: Boolean(currentUserId && blockState?.blockedBy === currentUserId),
        }
      : {}),
  };
}

function mapOwnProfile(row: UserRow): OwnUserProfile {
  const now = row.db_now ? new Date(row.db_now) : new Date();
  const settings = normalizeUserSettings(row.privacy_settings);
  return {
    ...mapPublicUser(row),
    email: row.email,
    createdAt: row.created_at.toISOString(),
    spaceOnboardingCompleted: Boolean(settings.spaceOnboardingCompleted),
    settings,
    nameUpdatedAt: row.name_updated_at
      ? new Date(row.name_updated_at).toISOString()
      : null,
    usernameUpdatedAt: row.username_updated_at
      ? new Date(row.username_updated_at).toISOString()
      : null,
    nextNameUpdateAt: computeNextUpdateAt(
      row.name_updated_at,
      NAME_UPDATE_COOLDOWN_DAYS,
      now
    ),
    nextUsernameUpdateAt: computeNextUpdateAt(
      row.username_updated_at,
      USERNAME_UPDATE_COOLDOWN_DAYS,
      now
    ),
    ...(row.today_dhaka
      ? {
          postEditQuota: computePostEditQuota(
            row.post_edit_date,
            row.post_edit_count,
            row.today_dhaka
          ),
        }
      : {}),
  };
}

export async function getOwnProfile(userId: string): Promise<OwnUserProfile> {
  const result = await query<UserRow>(
    `SELECT
       id,
       name,
       email,
       username,
       avatar_url,
       bio,
       privacy_settings,
       post_edit_date::text AS post_edit_date,
       post_edit_count,
       ((NOW() AT TIME ZONE 'Asia/Dhaka')::date)::text AS today_dhaka,
       name_updated_at,
       username_updated_at,
       NOW() AS db_now,
       is_verified,
       verified_until,
       followers_count,
       following_count,
       last_seen,
       created_at
     FROM users
     WHERE id = $1 AND is_active = TRUE`,
    [userId]
  );

  const user = result.rows[0];
  if (!user) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  return {
    ...mapOwnProfile(user),
    followersCount: Number(user.followers_count ?? 0),
    followingCount: Number(user.following_count ?? 0),
  };
}

export async function updateOwnProfile(
  userId: string,
  input: UpdateProfileInput
): Promise<OwnUserProfile> {
  const updated = await withTransaction(async (client) => {
    const currentRes = await client.query<UserRow>(
      `SELECT
         id,
         name,
         email,
         username,
         avatar_url,
         bio,
         privacy_settings,
         post_edit_date::text AS post_edit_date,
         post_edit_count,
         ((NOW() AT TIME ZONE 'Asia/Dhaka')::date)::text AS today_dhaka,
         name_updated_at,
         username_updated_at,
         NOW() AS db_now,
         is_verified,
         verified_until,
         followers_count,
         following_count,
         last_seen,
         created_at
       FROM users
       WHERE id = $1 AND is_active = TRUE
       FOR UPDATE`,
      [userId]
    );
    const current = currentRes.rows[0];
    if (!current) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const dbNow = current.db_now ? new Date(current.db_now) : new Date();
    const nameChanged =
      input.name !== undefined && input.name !== current.name;
    const usernameChanged =
      input.username !== undefined && input.username !== current.username;

    if (usernameChanged) {
      assertFieldCooldown(
        "username",
        current.username_updated_at,
        USERNAME_UPDATE_COOLDOWN_DAYS,
        dbNow
      );
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM users WHERE LOWER(username) = LOWER($1) AND id != $2",
        [input.username, userId]
      );
      if (existing.rowCount && existing.rowCount > 0) {
        throw new AppError("Username is already taken", 409, "USERNAME_TAKEN");
      }
    }

    if (nameChanged) {
      assertFieldCooldown(
        "name",
        current.name_updated_at,
        NAME_UPDATE_COOLDOWN_DAYS,
        dbNow
      );
    }

    const updates: string[] = [];
    const values: unknown[] = [];

    if (nameChanged) {
      values.push(input.name);
      updates.push(`name = $${values.length}`);
      updates.push("name_updated_at = NOW()");
    }
    if (usernameChanged) {
      values.push(input.username);
      updates.push(`username = $${values.length}`);
      updates.push("username_updated_at = NOW()");
    }
    if (input.bio !== undefined) {
      const normalizedBio = input.bio.trim();
      if (normalizedBio.length > 200) {
        throw new AppError(
          "Bio must be 200 characters or less",
          400,
          "VALIDATION_ERROR"
        );
      }
      values.push(normalizedBio);
      updates.push(`bio = $${values.length}`);
    }
    if (input.avatarUrl !== undefined) {
      values.push(input.avatarUrl);
      updates.push(`avatar_url = $${values.length}`);
    }

    if (updates.length === 0) {
      return current;
    }

    values.push(userId);
    try {
      const result = await client.query<UserRow>(
        `UPDATE users
         SET ${updates.join(", ")}, updated_at = NOW()
         WHERE id = $${values.length} AND is_active = TRUE
         RETURNING
           id,
           name,
           email,
           username,
           avatar_url,
           bio,
           privacy_settings,
           post_edit_date::text AS post_edit_date,
           post_edit_count,
           ((NOW() AT TIME ZONE 'Asia/Dhaka')::date)::text AS today_dhaka,
           name_updated_at,
           username_updated_at,
           NOW() AS db_now,
           is_verified,
           verified_until,
           followers_count,
           following_count,
           last_seen,
           created_at`,
        values
      );
      const row = result.rows[0];
      if (!row) {
        throw new AppError("User not found", 404, "USER_NOT_FOUND");
      }
      return row;
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: unknown }).code === "23505"
      ) {
        throw new AppError("Username is already taken", 409, "USERNAME_TAKEN");
      }
      throw error;
    }
  });

  return {
    ...mapOwnProfile(updated),
    followersCount: Number(updated.followers_count ?? 0),
    followingCount: Number(updated.following_count ?? 0),
  };
}

export async function searchUsers(
  currentUserId: string,
  searchQuery: string,
  limit: number
): Promise<PublicUser[]> {
  const cappedLimit = Math.max(1, Math.min(Math.trunc(limit) || 10, 10));
  const cleaned = searchQuery.replace(/^@+/, "").trim();
  const blockMap = await getBlockedStatusMapForUser(currentUserId);

  if (!cleaned) {
    const result = await query<UserRow>(
      `SELECT id, name, email, username, avatar_url, bio, is_verified, verified_until, last_seen, created_at
       FROM users
       WHERE id != $1 AND is_active = TRUE
        ORDER BY last_seen DESC
        LIMIT $2`,
      [currentUserId, cappedLimit]
    );
    return result.rows.map((row) =>
      mapPublicUser(row, blockMap.get(row.id), currentUserId)
    );
  }

  const escaped = cleaned.replace(/[\\%_]/g, "\\$&");
  const pattern = `%${escaped}%`;
  const result = await query<UserRow>(
    `SELECT id, name, email, username, avatar_url, bio, is_verified, verified_until, last_seen, created_at
     FROM users
     WHERE id != $1
       AND is_active = TRUE
       AND (LOWER(username) LIKE LOWER($2) ESCAPE '\\' OR LOWER(name) LIKE LOWER($2) ESCAPE '\\')
     ORDER BY
       CASE WHEN LOWER(username) = LOWER($3) THEN 0 ELSE 1 END,
        name ASC
      LIMIT $4`,
    [currentUserId, pattern, cleaned, cappedLimit]
  );

  return result.rows.map((row) =>
    mapPublicUser(row, blockMap.get(row.id), currentUserId)
  );
}

export async function getUserByUsername(
  username: string,
  currentUserId?: string
): Promise<PublicUser> {
  const normalized = username.replace(/^@+/, "").trim().toLowerCase();
  const prefixed = normalized.startsWith("beesky.")
    ? normalized
    : `beesky.${normalized}`;
  const result = await query<UserRow>(
    `SELECT id, name, email, username, avatar_url, bio, is_verified, verified_until, followers_count, following_count, last_seen, created_at
     FROM users
     WHERE LOWER(username) IN (LOWER($1), LOWER($2)) AND is_active = TRUE
     ORDER BY CASE WHEN LOWER(username) = LOWER($1) THEN 0 ELSE 1 END
     LIMIT 1`,
    [normalized, prefixed]
  );

  const user = result.rows[0];
  if (!user) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  const relationship =
    currentUserId && currentUserId !== user.id
      ? await getRelationshipBetweenUsers(currentUserId, user.id)
      : null;

  if (relationship?.status === "blocked") {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  return {
    ...mapPublicUser(user, undefined, currentUserId),
    followersCount: Number(user.followers_count ?? 0),
    followingCount: Number(user.following_count ?? 0),
  };
}

export async function getRecentContacts(currentUserId: string): Promise<PublicUser[]> {
  const [result, blockMap] = await Promise.all([
    query<UserRow>(
      `SELECT DISTINCT u.id, u.name, u.email, u.username, u.avatar_url, u.bio, u.is_verified, u.verified_until, u.last_seen, u.created_at,
              c.updated_at AS conversation_updated_at
       FROM conversation_participants cp_self
       JOIN conversations c ON c.id = cp_self.conversation_id
       JOIN conversation_participants cp_other
         ON cp_other.conversation_id = c.id AND cp_other.user_id != $1
       JOIN users u ON u.id = cp_other.user_id
       WHERE cp_self.user_id = $1 AND u.is_active = TRUE
       ORDER BY c.updated_at DESC
       LIMIT 50`,
      [currentUserId]
    ),
    getBlockedStatusMapForUser(currentUserId),
  ]);

  return result.rows.map((row) =>
    mapPublicUser(row, blockMap.get(row.id), currentUserId)
  );
}

export async function updateLastSeen(userId: string): Promise<Date> {
  const result = await query<{ last_seen: Date }>(
    `UPDATE users
     SET last_seen = NOW(), updated_at = NOW()
     WHERE id = $1
     RETURNING last_seen`,
    [userId]
  );

  return result.rows[0]?.last_seen ?? new Date();
}


export async function updateOwnSettings(
  userId: string,
  partial: Partial<UserPrivacySettings>
): Promise<UserPrivacySettings> {
  const current = await query<{ privacy_settings: unknown }>(
    `SELECT privacy_settings FROM users WHERE id = $1 AND is_active = TRUE`,
    [userId]
  );

  if (!current.rows[0]) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  const merged = normalizeUserSettings({
    ...(current.rows[0].privacy_settings ?? DEFAULT_USER_SETTINGS),
    ...partial,
  });

  await query(
    `UPDATE users
     SET privacy_settings = $1::jsonb, updated_at = NOW()
     WHERE id = $2`,
    [JSON.stringify(merged), userId]
  );

  return merged;
}

export async function reportUser(
  reporterId: string,
  reportedUserId: string,
  input: { reason: string; details?: string; conversationId?: string }
): Promise<{ id: string; createdAt: string }> {
  if (reporterId === reportedUserId) {
    throw new AppError("You cannot report yourself", 400, "INVALID_REPORT_TARGET");
  }

  const targetRes = await query<{ id: string }>(
    `SELECT id FROM users WHERE id = $1 AND is_active = TRUE`,
    [reportedUserId]
  );
  if (!targetRes.rowCount || targetRes.rowCount === 0) {
    throw new AppError("Target user not found", 404, "USER_NOT_FOUND");
  }

  const res = await query<{ id: string; created_at: Date }>(
    `INSERT INTO user_reports (reporter_id, reported_user_id, conversation_id, reason, details)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, created_at`,
    [
      reporterId,
      reportedUserId,
      input.conversationId ?? null,
      input.reason,
      input.details ?? "",
    ]
  );

  return {
    id: res.rows[0].id,
    createdAt: res.rows[0].created_at.toISOString(),
  };
}
