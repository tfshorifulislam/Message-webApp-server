import type { PoolClient } from "pg";

const HASHTAG_REGEX = /(?:^|[^A-Za-z0-9_])#([A-Za-z0-9_]{1,64})/g;

/**
 * Extracts unique, lowercase hashtag names (without '#') from a post caption/text.
 */
export function extractHashtags(text: string | null | undefined): string[] {
  if (!text) return [];
  const tags = new Set<string>();
  HASHTAG_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HASHTAG_REGEX.exec(text)) !== null) {
    const normalized = match[1].trim().toLowerCase();
    if (normalized.length > 0 && normalized.length <= 64) {
      tags.add(normalized);
    }
  }
  return Array.from(tags);
}

/**
 * Synchronizes `hashtags` and `status_hashtags` for a status inside the
 * caller's database transaction. Uses bulk UNNEST/ANY queries (no N+1).
 */
export async function syncStatusHashtags(
  client: PoolClient,
  statusId: string,
  text: string | null | undefined
): Promise<void> {
  await client.query(`DELETE FROM status_hashtags WHERE status_id = $1`, [
    statusId,
  ]);

  const tags = extractHashtags(text);
  if (tags.length === 0) return;

  await client.query(
    `INSERT INTO hashtags (name)
     SELECT UNNEST($1::text[])
     ON CONFLICT (name) DO NOTHING`,
    [tags]
  );

  await client.query(
    `INSERT INTO status_hashtags (status_id, hashtag_id)
     SELECT $1, id
     FROM hashtags
     WHERE name = ANY($2::text[])
     ON CONFLICT (status_id, hashtag_id) DO NOTHING`,
    [statusId, tags]
  );
}
