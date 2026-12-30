import type { PoolClient } from "pg";
import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import type { StatusItem } from "../statuses/statuses.types";
import type { SpaceSummary } from "./spaces.types";

/**
 * Validates that a Space exists and returns its summary.
 */
export async function assertSpaceExists(
  spaceId: string,
  client?: PoolClient
): Promise<SpaceSummary> {
  const runner = client
    ? client.query.bind(client)
    : query;
  const res = await runner<{ id: string; name: string }>(
    `SELECT id, name FROM spaces WHERE id = $1`,
    [spaceId]
  );
  if (res.rows.length === 0) {
    throw new AppError("Space not found", 404, "SPACE_NOT_FOUND");
  }
  return res.rows[0];
}

/**
 * Batch-hydrates `space` onto StatusItem arrays in a single query.
 */
export async function attachSpaceToStatuses<T extends StatusItem>(
  items: T[]
): Promise<T[]> {
  if (items.length === 0) return items;

  const statusIds = items.map((item) => item.id);
  const res = await query<{
    status_id: string;
    space_id: string;
    space_name: string;
  }>(
    `SELECT s.id AS status_id, sp.id AS space_id, sp.name AS space_name
     FROM user_statuses s
     JOIN spaces sp ON sp.id = s.space_id
     WHERE s.id = ANY($1::uuid[]) AND s.space_id IS NOT NULL`,
    [statusIds]
  );

  if (res.rows.length === 0) {
    return items.map((item) => ({ ...item, space: null }));
  }

  const spaceMap = new Map<string, SpaceSummary>();
  for (const row of res.rows) {
    spaceMap.set(row.status_id, {
      id: row.space_id,
      name: row.space_name,
    });
  }

  return items.map((item) => ({
    ...item,
    space: spaceMap.get(item.id) ?? null,
  }));
}
