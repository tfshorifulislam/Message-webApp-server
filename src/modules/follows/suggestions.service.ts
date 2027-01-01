
import { query } from "../../config/database";
import { isVerifiedUntilActive } from "../subscription/verified-status";

export interface SuggestedFollowUser {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  isVerified: boolean;
}

interface CacheEntry {
  data: SuggestedFollowUser[];
  expiresAt: number;
}

const suggestionCache = new Map<string, CacheEntry>();
const suggestionInflight = new Map<string, Promise<SuggestedFollowUser[]>>();

const SUGGESTION_TTL_MS = 5 * 60 * 1000;
const MAX_SUGGESTIONS = 12;

export async function getSuggestedFollows(
  viewerId: string,
  limit: number
): Promise<SuggestedFollowUser[]> {
  const safeLimit = Math.max(
    1,
    Math.min(MAX_SUGGESTIONS, Math.floor(Number(limit) || 1))
  );

  const now = Date.now();
  const cached = suggestionCache.get(viewerId);

  if (cached && cached.expiresAt > now) {
    return cached.data.slice(0, safeLimit);
  }

  if (cached) {
    suggestionCache.delete(viewerId);
  }

  const existing = suggestionInflight.get(viewerId);

  if (existing) {
    return existing.then((data) => data.slice(0, safeLimit));
  }

  const promise = (async (): Promise<SuggestedFollowUser[]> => {
    const res = await query<{
      id: string;
      username: string;
      name: string;
      avatar_url: string | null;
      is_verified: boolean;
      verified_until: Date | null;
    }>(
      `SELECT u.id, u.username, u.name, u.avatar_url, u.is_verified, u.verified_until
       FROM users u
       WHERE u.id <> $1::uuid
         AND u.is_active = TRUE
         AND NOT EXISTS (
           SELECT 1 FROM user_follows f
           WHERE f.follower_id = $1::uuid
             AND f.following_id = u.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM user_relationships r
           WHERE r.status = 'blocked'
             AND r.user_one_id = LEAST($1::uuid, u.id)
             AND r.user_two_id = GREATEST($1::uuid, u.id)
         )
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT $2`,
      [viewerId, MAX_SUGGESTIONS]
    );

    const data: SuggestedFollowUser[] = res.rows.map((r) => ({
      userId: r.id,
      username: r.username,
      displayName: r.name,
      avatarUrl: r.avatar_url,
      isVerified: isVerifiedUntilActive(
        r.verified_until,
        Boolean(r.is_verified)
      ),
    }));

    suggestionCache.set(viewerId, {
      data,
      expiresAt: Date.now() + SUGGESTION_TTL_MS,
    });

    return data;
  })();

  suggestionInflight.set(viewerId, promise);

  try {
    const data = await promise;
    return data.slice(0, safeLimit);
  } finally {
    if (suggestionInflight.get(viewerId) === promise) {
      suggestionInflight.delete(viewerId);
    }
  }
}


export function invalidateSuggestionCache(viewerId: string): void {
  suggestionCache.delete(viewerId);
  suggestionInflight.delete(viewerId);
}
