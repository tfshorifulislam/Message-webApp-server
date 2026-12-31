import { query, withTransaction } from "../../config/database";
import { googleOAuthClient, googleRedirectUri } from "../../config/google";
import config from "../../config";
import { AppError } from "../../utils/app-error";
import { signAuthToken } from "../../utils/jwt";
import { generateUniqueUsername } from "../../utils/username";
import { AuthUserResponse, GoogleUserProfile } from "./auth.types";

interface UserRow {
  id: string;
  google_id: string;
  name: string;
  email: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  privacy_settings?: unknown;
  is_active: boolean;
  last_seen: Date;
  created_at: Date;
}

function mapUserRow(row: UserRow): AuthUserResponse {
  const privacy =
    row.privacy_settings && typeof row.privacy_settings === "object"
      ? (row.privacy_settings as Record<string, unknown>)
      : null;
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    username: row.username,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    spaceOnboardingCompleted: privacy?.spaceOnboardingCompleted === true,
    lastSeen: row.last_seen.toISOString(),
    createdAt: row.created_at.toISOString(),
  };
}

export function getGoogleAuthUrl(state: string): string {
  return googleOAuthClient.generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    state,
    prompt: "select_account",
    redirect_uri: googleRedirectUri,
  });
}

export async function verifyGoogleIdTokenAndGetProfile(
  idToken: string
): Promise<GoogleUserProfile> {
  if (!idToken || !idToken.trim()) {
    throw new AppError("Google ID token is required", 400, "MISSING_ID_TOKEN");
  }

  try {
    const ticket = await googleOAuthClient.verifyIdToken({
      idToken: idToken.trim(),
      audience: config.google.clientId,
    });

    const payload = ticket.getPayload();
    if (!payload || !payload.sub || !payload.email) {
      throw new AppError("Invalid Google user payload", 401, "GOOGLE_AUTH_FAILED");
    }

    if (!payload.email_verified) {
      throw new AppError("Google account email is not verified", 403, "EMAIL_NOT_VERIFIED");
    }

    return {
      googleId: payload.sub,
      email: payload.email.toLowerCase(),
      name: payload.name?.trim() || payload.email.split("@")[0],
      avatarUrl: payload.picture || null,
    };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError("Invalid or expired Google ID token", 401, "GOOGLE_AUTH_FAILED");
  }
}

export async function verifyGoogleCodeAndGetProfile(
  code: string
): Promise<GoogleUserProfile> {
  let idToken: string | null | undefined;

  try {
    const { tokens } = await googleOAuthClient.getToken({
      code,
      redirect_uri: googleRedirectUri,
    });
    idToken = tokens.id_token;
  } catch {
    throw new AppError("Failed to exchange Google authorization code", 401, "GOOGLE_AUTH_FAILED");
  }

  if (!idToken) {
    throw new AppError("Google ID token was not returned", 401, "GOOGLE_AUTH_FAILED");
  }

  return verifyGoogleIdTokenAndGetProfile(idToken);
}

export async function findOrCreateGoogleUser(
  profile: GoogleUserProfile
): Promise<{ user: AuthUserResponse; token: string }> {
  const user = await withTransaction(async (client) => {
    const byGoogleId = await client.query<UserRow>(
      `SELECT id, google_id, name, email, username, avatar_url, bio, privacy_settings, is_active, last_seen, created_at
       FROM users
       WHERE google_id = $1`,
      [profile.googleId]
    );

    if (byGoogleId.rows[0]) {
      const existingUser = byGoogleId.rows[0];
      if (!existingUser.is_active) {
        throw new AppError("User account is inactive", 403, "ACCOUNT_INACTIVE");
      }

      const updated = await client.query<UserRow>(
        `UPDATE users
         SET last_seen = NOW()
         WHERE id = $1
         RETURNING id, google_id, name, email, username, avatar_url, bio, privacy_settings, is_active, last_seen, created_at`,
        [existingUser.id]
      );

      return updated.rows[0];
    }

    // Security: never automatically link unrelated accounts solely by email match.
    const byEmail = await client.query<{ id: string }>(
      "SELECT id FROM users WHERE LOWER(email) = LOWER($1)",
      [profile.email]
    );

    if (byEmail.rowCount && byEmail.rowCount > 0) {
      throw new AppError(
        "An account with this email is already registered under a different Google identity",
        409,
        "EMAIL_CONFLICT"
      );
    }

    const username = await generateUniqueUsername(client, profile.email, profile.name);

    const inserted = await client.query<UserRow>(
      `INSERT INTO users (google_id, name, email, username, avatar_url)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, google_id, name, email, username, avatar_url, bio, privacy_settings, is_active, last_seen, created_at`,
      [profile.googleId, profile.name, profile.email, username, profile.avatarUrl]
    );

    return inserted.rows[0];
  });

  const token = signAuthToken({
    sub: user.id,
    email: user.email,
  });

  return {
    user: mapUserRow(user),
    token,
  };
}

export async function getAuthenticatedUserProfile(userId: string): Promise<AuthUserResponse> {
  const result = await query<UserRow>(
    `SELECT id, google_id, name, email, username, avatar_url, bio, privacy_settings, is_active, last_seen, created_at
     FROM users
     WHERE id = $1`,
    [userId]
  );

  const user = result.rows[0];
  if (!user) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  return mapUserRow(user);
}
