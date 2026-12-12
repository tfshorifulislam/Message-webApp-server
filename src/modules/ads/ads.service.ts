import type { PoolClient } from "pg";
import { pool, query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  mapStatusRow,
  type StatusRow,
} from "../statuses/statuses.service";
import type {
  AdCampaign,
  AdCampaignStatus,
  AdEventResult,
  AdPostImpressionInput,
  CreateAdCampaignInput,
  EligibleAdPost,
  SponsoredCandidate,
  UpdateAdCampaignInput,
} from "./ads.types";

/**
 * Sponsored-post campaigns.
 *
 * There is no payment provider integration yet, so campaigns are
 * created in `pending` review state and are never delivered until an
 * admin approves them (status `active`). `budget` is an impression
 * budget: the maximum number of sponsored impressions the campaign may
 * be served. Delivery eligibility (schedule, budget, per-viewer
 * frequency caps, blocks/hides) is enforced here and reused by the
 * personalized feed — sponsored items are inserted into the organic
 * ranking, never replacing it, and are tracked in ad_impressions /
 * ad_clicks separately from organic feed metrics.
 */

export const MIN_AD_BUDGET = 100;
export const MAX_AD_BUDGET = 100000;
const MAX_CAMPAIGN_DAYS = 180;
/** Sponsored items inserted per organic feed page (Status and Reels). */
export const SPONSORED_PER_PAGE = 2;
/** Candidates fetched for the feed to relevance-pick from. */
const SPONSORED_CANDIDATE_LIMIT = 20;

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Per-viewer frequency cap: max sponsored impressions per campaign per day. */
export const AD_FREQUENCY_CAP_PER_DAY = intEnv(
  "AD_FREQUENCY_CAP_PER_DAY",
  1
);

interface AdCampaignRow {
  id: string;
  advertiser_id: string;
  post_id: string;
  budget: number;
  start_at: Date;
  end_at: Date;
  status: AdCampaignStatus;
  impressions: string | number;
  clicks: string | number;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Stored status with schedule/budget exhaustion applied for display. */
function effectiveStatus(
  row: AdCampaignRow
): AdCampaignStatus {
  if (row.status !== "active") return row.status;
  const now = Date.now();
  if (now > row.end_at.getTime()) return "completed";
  if (Number(row.impressions) >= row.budget) return "completed";
  return row.status;
}

function mapCampaignRow(row: AdCampaignRow): AdCampaign {
  return {
    id: row.id,
    advertiserId: row.advertiser_id,
    postId: row.post_id,
    budget: row.budget,
    startAt: row.start_at.toISOString(),
    endAt: row.end_at.toISOString(),
    status: row.status,
    effectiveStatus: effectiveStatus(row),
    impressions: Number(row.impressions),
    clicks: Number(row.clicks),
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at ? row.reviewed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const CAMPAIGN_COLUMNS = `
  c.id, c.advertiser_id, c.post_id, c.budget, c.start_at, c.end_at,
  c.status, c.reviewed_by, c.reviewed_at, c.created_at, c.updated_at,
  COALESCE((SELECT COUNT(*) FROM ad_impressions ai
            WHERE ai.campaign_id = c.id), 0) AS impressions,
  COALESCE((SELECT COUNT(*) FROM ad_clicks ac
            WHERE ac.campaign_id = c.id), 0) AS clicks`;

/* ------------------------------------------------------------------ */
/* Campaign management                                                 */
/* ------------------------------------------------------------------ */

export async function createAdCampaign(
  userId: string,
  input: CreateAdCampaignInput
): Promise<AdCampaign> {
  const startAt = new Date(input.startAt);
  const endAt = new Date(input.endAt);
  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
    throw new AppError("Invalid campaign dates", 400, "INVALID_CAMPAIGN");
  }
  if (endAt <= startAt) {
    throw new AppError(
      "Campaign end must be after its start",
      400,
      "INVALID_CAMPAIGN"
    );
  }
  if (endAt <= new Date()) {
    throw new AppError("Campaign end must be in the future", 400, "INVALID_CAMPAIGN");
  }
  if (
    endAt.getTime() - startAt.getTime() >
    MAX_CAMPAIGN_DAYS * 24 * 60 * 60 * 1000
  ) {
    throw new AppError(
      `Campaign duration must not exceed ${MAX_CAMPAIGN_DAYS} days`,
      400,
      "INVALID_CAMPAIGN"
    );
  }

  const postRes = await query<{ deleted_at: Date | null; visibility: string }>(
    `SELECT deleted_at, visibility FROM user_statuses
     WHERE id = $1 AND user_id = $2`,
    [input.postId, userId]
  );
  const post = postRes.rows[0];
  if (!post) {
    // Not found or not owned: do not leak other users' posts.
    throw new AppError("Post not found", 404, "NOT_FOUND");
  }
  if (post.deleted_at !== null || post.visibility !== "public") {
    throw new AppError(
      "Only published public posts can be promoted",
      422,
      "POST_NOT_ELIGIBLE"
    );
  }

  const liveRes = await query<{ id: string }>(
    `SELECT id FROM ad_campaigns
     WHERE post_id = $1 AND status IN ('pending', 'active', 'paused')`,
    [input.postId]
  );
  if (liveRes.rowCount && liveRes.rowCount > 0) {
    throw new AppError(
      "This post already has a live campaign",
      409,
      "CAMPAIGN_EXISTS"
    );
  }

  try {
    const res = await query<AdCampaignRow>(
      `INSERT INTO ad_campaigns (advertiser_id, post_id, budget, start_at, end_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, advertiser_id, post_id, budget, start_at, end_at,
         status, reviewed_by, reviewed_at, created_at, updated_at,
         0 AS impressions, 0 AS clicks`,
      [userId, input.postId, input.budget, startAt, endAt]
    );
    return mapCampaignRow(res.rows[0]);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: string }).code === "23505"
    ) {
      throw new AppError(
        "This post already has a live campaign",
        409,
        "CAMPAIGN_EXISTS"
      );
    }
    throw error;
  }
}

export async function listMyAdCampaigns(
  userId: string,
  page: number,
  limit: number
): Promise<{
  items: AdCampaign[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const offset = (page - 1) * limit;
  const [res, countRes] = await Promise.all([
    query<AdCampaignRow>(
      `SELECT ${CAMPAIGN_COLUMNS}
       FROM ad_campaigns c
       WHERE c.advertiser_id = $1
       ORDER BY c.created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM ad_campaigns WHERE advertiser_id = $1",
      [userId]
    ),
  ]);
  const total = Number(countRes.rows[0]?.count ?? 0);
  return {
    items: res.rows.map(mapCampaignRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

async function fetchCampaignRow(campaignId: string): Promise<AdCampaignRow | null> {
  const res = await query<AdCampaignRow>(
    `SELECT ${CAMPAIGN_COLUMNS} FROM ad_campaigns c WHERE c.id = $1`,
    [campaignId]
  );
  return res.rows[0] ?? null;
}

export async function getAdCampaign(
  requesterId: string,
  isAdmin: boolean,
  campaignId: string
): Promise<AdCampaign> {
  const row = await fetchCampaignRow(campaignId);
  if (!row || (row.advertiser_id !== requesterId && !isAdmin)) {
    throw new AppError("Campaign not found", 404, "NOT_FOUND");
  }
  return mapCampaignRow(row);
}

export async function updateAdCampaign(
  requesterId: string,
  isAdmin: boolean,
  campaignId: string,
  input: UpdateAdCampaignInput
): Promise<AdCampaign> {
  const row = await fetchCampaignRow(campaignId);
  if (!row || (row.advertiser_id !== requesterId && !isAdmin)) {
    throw new AppError("Campaign not found", 404, "NOT_FOUND");
  }
  const current = effectiveStatus(row);

  let nextStatus = row.status;
  let reviewed = false;
  if (input.status !== undefined) {
    if (input.status === "rejected") {
      if (!isAdmin) {
        throw new AppError(
          "Only admins can reject campaigns",
          403,
          "FORBIDDEN"
        );
      }
      if (row.status !== "pending") {
        throw new AppError(
          "Only a pending campaign can be rejected",
          409,
          "CAMPAIGN_NOT_PENDING"
        );
      }
      nextStatus = "rejected";
      reviewed = true;
    } else if (input.status === "active") {
      if (row.status === "pending") {
        // Approving a pending-review campaign is an admin action.
        if (!isAdmin) {
          throw new AppError(
            "Campaigns require admin approval before activation",
            403,
            "FORBIDDEN"
          );
        }
        nextStatus = "active";
        reviewed = true;
      } else if (row.status === "paused") {
        nextStatus = "active";
      } else {
        throw new AppError(
          `A ${current} campaign cannot be activated`,
          409,
          "CAMPAIGN_NOT_RESUMABLE"
        );
      }
    } else if (input.status === "paused") {
      if (row.status !== "active") {
        throw new AppError(
          "Only an active campaign can be paused",
          409,
          "CAMPAIGN_NOT_PAUSABLE"
        );
      }
      nextStatus = "paused";
    }
  }

  const editable = ["pending", "active", "paused"].includes(row.status);
  if ((input.budget !== undefined || input.endAt !== undefined) && !editable) {
    throw new AppError(
      `A ${current} campaign can no longer be edited`,
      409,
      "CAMPAIGN_NOT_EDITABLE"
    );
  }

  let nextBudget = row.budget;
  if (input.budget !== undefined) {
    if (input.budget < Number(row.impressions)) {
      throw new AppError(
        "Budget cannot be below impressions already served",
        400,
        "INVALID_CAMPAIGN"
      );
    }
    nextBudget = input.budget;
  }

  let nextEndAt = row.end_at;
  if (input.endAt !== undefined) {
    nextEndAt = new Date(input.endAt);
    if (Number.isNaN(nextEndAt.getTime()) || nextEndAt <= row.start_at) {
      throw new AppError(
        "Campaign end must be after its start",
        400,
        "INVALID_CAMPAIGN"
      );
    }
    if (
      nextEndAt.getTime() - row.start_at.getTime() >
      MAX_CAMPAIGN_DAYS * 24 * 60 * 60 * 1000
    ) {
      throw new AppError(
        `Campaign duration must not exceed ${MAX_CAMPAIGN_DAYS} days`,
        400,
        "INVALID_CAMPAIGN"
      );
    }
  }

  const res = await query<AdCampaignRow>(
    `UPDATE ad_campaigns
     SET status = $3, budget = $4, end_at = $5,
         reviewed_by = CASE WHEN $6 THEN $1 ELSE reviewed_by END,
         reviewed_at = CASE WHEN $6 THEN NOW() ELSE reviewed_at END,
         updated_at = NOW()
     WHERE id = $2
     RETURNING id, advertiser_id, post_id, budget, start_at, end_at,
       status, reviewed_by, reviewed_at, created_at, updated_at,
       COALESCE((SELECT COUNT(*) FROM ad_impressions ai
                 WHERE ai.campaign_id = ad_campaigns.id), 0) AS impressions,
       COALESCE((SELECT COUNT(*) FROM ad_clicks ac
                 WHERE ac.campaign_id = ad_campaigns.id), 0) AS clicks`,
    [requesterId, campaignId, nextStatus, nextBudget, nextEndAt, reviewed]
  );
  return mapCampaignRow(res.rows[0]);
}

export async function cancelAdCampaign(
  requesterId: string,
  isAdmin: boolean,
  campaignId: string
): Promise<AdCampaign> {
  const row = await fetchCampaignRow(campaignId);
  if (!row || (row.advertiser_id !== requesterId && !isAdmin)) {
    throw new AppError("Campaign not found", 404, "NOT_FOUND");
  }
  if (!["pending", "active", "paused"].includes(row.status)) {
    throw new AppError(
      `A ${effectiveStatus(row)} campaign cannot be cancelled`,
      409,
      "CAMPAIGN_NOT_CANCELLABLE"
    );
  }
  const res = await query<AdCampaignRow>(
    `UPDATE ad_campaigns
     SET status = 'cancelled', updated_at = NOW()
     WHERE id = $1
     RETURNING id, advertiser_id, post_id, budget, start_at, end_at,
       status, reviewed_by, reviewed_at, created_at, updated_at,
       COALESCE((SELECT COUNT(*) FROM ad_impressions ai
                 WHERE ai.campaign_id = ad_campaigns.id), 0) AS impressions,
       COALESCE((SELECT COUNT(*) FROM ad_clicks ac
                 WHERE ac.campaign_id = ad_campaigns.id), 0) AS clicks`,
    [campaignId]
  );
  return mapCampaignRow(res.rows[0]);
}

/** The owner's promotable posts, flagged when a live campaign exists. */
export async function listMyEligiblePosts(
  userId: string,
  page: number,
  limit: number
): Promise<{
  items: EligibleAdPost[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const offset = (page - 1) * limit;
  const [res, countRes] = await Promise.all([
    query<StatusRow & { reacted_by_me: boolean; has_live_campaign: boolean }>(
      `SELECT
         s.id, s.user_id, s.type, s.text_content, s.background_color,
         s.image_public_id, s.image_url, s.image_mime_type,
         s.image_byte_size, s.video_public_id, s.video_url,
         s.video_mime_type, s.video_byte_size, s.video_duration_seconds,
         s.video_width, s.video_height, s.visibility, s.created_at,
         s.music_track_id, s.music_start_seconds, s.music_end_seconds,
         NULL AS mt_title, NULL AS mt_artist, NULL AS mt_language,
         NULL AS mt_genre, NULL AS mt_mood, NULL AS mt_duration_seconds,
         NULL AS mt_audio_url, NULL AS mt_cover_image_url,
         NULL AS mt_license_type, NULL AS mt_source,
         FALSE AS mt_is_trending, NULL AS mt_play_count,
         u.name AS author_name, u.username AS author_username,
         u.avatar_url AS author_avatar_url,
         (SELECT COUNT(*)::int FROM status_reactions sr
          WHERE sr.status_id = s.id) AS reaction_count,
         EXISTS (SELECT 1 FROM status_reactions sr2
                 WHERE sr2.status_id = s.id AND sr2.user_id = $1) AS reacted_by_me,
         EXISTS (SELECT 1 FROM ad_campaigns c
                 WHERE c.post_id = s.id
                   AND c.status IN ('pending', 'active', 'paused'))
           AS has_live_campaign
       FROM user_statuses s
       JOIN users u ON u.id = s.user_id
       WHERE s.user_id = $1 AND s.deleted_at IS NULL
         AND s.visibility = 'public'
       ORDER BY s.created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM user_statuses
       WHERE user_id = $1 AND deleted_at IS NULL AND visibility = 'public'`,
      [userId]
    ),
  ]);
  const total = Number(countRes.rows[0]?.count ?? 0);
  return {
    items: res.rows.map((row) => ({
      ...mapStatusRow(row),
      hasLiveCampaign: Boolean(row.has_live_campaign),
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

/* ------------------------------------------------------------------ */
/* Sponsored delivery                                                  */
/* ------------------------------------------------------------------ */

const SPONSORED_SELECT_COLUMNS = `
  s.id,
  s.user_id,
  s.type,
  s.text_content,
  s.background_color,
  s.image_public_id,
  s.image_url,
  s.image_mime_type,
  s.image_byte_size,
  s.video_public_id,
  s.video_url,
  s.video_mime_type,
  s.video_byte_size,
  s.video_duration_seconds,
  s.video_width,
  s.video_height,
  s.visibility,
  s.created_at,
  s.music_track_id,
  s.music_start_seconds,
  s.music_end_seconds,
  mt.title AS mt_title,
  mt.artist AS mt_artist,
  mt.language AS mt_language,
  mt.genre AS mt_genre,
  mt.mood AS mt_mood,
  mt.duration_seconds AS mt_duration_seconds,
  mt.audio_url AS mt_audio_url,
  mt.cover_image_url AS mt_cover_image_url,
  mt.license_type AS mt_license_type,
  mt.source AS mt_source,
  mt.is_trending AS mt_is_trending,
  mt.play_count AS mt_play_count,
  u.name AS author_name,
  u.username AS author_username,
  u.avatar_url AS author_avatar_url,
  (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
  EXISTS (
    SELECT 1 FROM status_reactions sr2
    WHERE sr2.status_id = s.id AND sr2.user_id = $1
  ) AS reacted_by_me`;

/**
 * Eligible sponsored candidates for a viewer: approved (active),
 * in-schedule campaigns with impression budget remaining, excluding
 * the viewer's own campaigns, blocked pairs (either direction),
 * feed-hidden posts and anything already in the organic page. The
 * per-viewer frequency cap (impressions today) is applied here too.
 */
export async function fetchSponsoredCandidates(
  userId: string,
  options: {
    type?: "text" | "image" | "video";
    excludeStatusIds?: string[];
    limit?: number;
  }
): Promise<SponsoredCandidate[]> {
  const params: Array<string | number | string[]> = [
    userId,
    AD_FREQUENCY_CAP_PER_DAY,
  ];
  const typeCondition = options.type
    ? `AND s.type = $${params.push(options.type)}`
    : "";
  const excludeCondition =
    options.excludeStatusIds && options.excludeStatusIds.length > 0
      ? `AND s.id <> ALL($${params.push(options.excludeStatusIds)})`
      : "";
  const limit = Math.min(
    SPONSORED_CANDIDATE_LIMIT,
    Math.max(1, options.limit ?? SPONSORED_CANDIDATE_LIMIT)
  );
  params.push(limit);

  const res = await query<
    StatusRow & { campaign_id: string; advertiser_id: string }
  >(
    `SELECT ${SPONSORED_SELECT_COLUMNS}, c.id AS campaign_id,
            c.advertiser_id
     FROM ad_campaigns c
     JOIN user_statuses s ON s.id = c.post_id
     JOIN users u ON u.id = s.user_id
     LEFT JOIN music_tracks mt
       ON mt.id = s.music_track_id AND mt.is_active = TRUE
     WHERE c.status = 'active'
       AND c.start_at <= NOW() AND c.end_at > NOW()
       AND c.advertiser_id <> $1
       AND s.user_id <> $1
       AND s.deleted_at IS NULL
       AND s.visibility = 'public'
       AND u.is_active = TRUE
       AND NOT EXISTS (
         SELECT 1 FROM user_relationships ur
         WHERE ur.status = 'blocked'
           AND (
             (ur.user_one_id = $1 AND ur.user_two_id = s.user_id)
             OR (ur.user_one_id = s.user_id AND ur.user_two_id = $1)
           )
       )
       AND NOT EXISTS (
         SELECT 1 FROM feed_hidden_posts fh
         WHERE fh.user_id = $1 AND fh.status_id = s.id
       )
       AND (SELECT COUNT(*) FROM ad_impressions ai
            WHERE ai.campaign_id = c.id) < c.budget
       AND (SELECT COUNT(*) FROM ad_impressions ai2
            WHERE ai2.user_id = $1 AND ai2.campaign_id = c.id
              AND ai2.impressed_at >= date_trunc('day', NOW())) < $2
       ${typeCondition}
       ${excludeCondition}
     ORDER BY c.created_at DESC
     LIMIT $${params.length}`,
    params
  );

  return res.rows.map((row) => ({
    campaignId: row.campaign_id,
    advertiserId: row.advertiser_id,
    row,
  }));
}

/* ------------------------------------------------------------------ */
/* Impressions & clicks (separate from organic metrics)                */
/* ------------------------------------------------------------------ */

interface DeliverableCampaignRow {
  advertiser_id: string;
  post_id: string;
  budget: number;
}

/**
 * Validates that a campaign is currently deliverable to this viewer.
 * Runs inside the caller's transaction with the campaign row locked so
 * budget checks cannot race concurrent impressions.
 */
async function assertDeliverable(
  client: PoolClient,
  userId: string,
  input: AdPostImpressionInput
): Promise<DeliverableCampaignRow> {
  const res = await client.query<
    DeliverableCampaignRow & { status: string; start_at: Date; end_at: Date }
  >(
    `SELECT c.advertiser_id, c.post_id, c.budget, c.status,
            c.start_at, c.end_at
     FROM ad_campaigns c
     WHERE c.id = $1
     FOR UPDATE OF c`,
    [input.campaignId]
  );
  const campaign = res.rows[0];
  if (!campaign || campaign.post_id !== input.postId) {
    throw new AppError("Campaign not found", 404, "NOT_FOUND");
  }
  const now = Date.now();
  if (
    campaign.status !== "active" ||
    now < campaign.start_at.getTime() ||
    now >= campaign.end_at.getTime()
  ) {
    throw new AppError("Campaign is not active", 409, "CAMPAIGN_NOT_ACTIVE");
  }
  if (campaign.advertiser_id === userId) {
    throw new AppError(
      "Advertisers do not record their own sponsored events",
      403,
      "FORBIDDEN"
    );
  }

  const postRes = await client.query<{ id: string }>(
    `SELECT s.id
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = $1
       AND s.deleted_at IS NULL
       AND s.visibility = 'public'
       AND u.is_active = TRUE
       AND NOT EXISTS (
         SELECT 1 FROM user_relationships ur
         WHERE ur.status = 'blocked'
           AND (
             (ur.user_one_id = $2 AND ur.user_two_id = s.user_id)
             OR (ur.user_one_id = s.user_id AND ur.user_two_id = $2)
           )
       )`,
    [input.postId, userId]
  );
  if (postRes.rows.length === 0) {
    throw new AppError("Sponsored post is not available", 404, "NOT_FOUND");
  }
  return campaign;
}

export async function recordAdImpression(
  userId: string,
  input: AdPostImpressionInput
): Promise<AdEventResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const campaign = await assertDeliverable(client, userId, input);

    const countRes = await client.query<{ count: string; today: string }>(
      `SELECT
         (SELECT COUNT(*) FROM ad_impressions
          WHERE campaign_id = $1)::text AS count,
         (SELECT COUNT(*) FROM ad_impressions
          WHERE campaign_id = $1 AND user_id = $2
            AND impressed_at >= date_trunc('day', NOW()))::text AS today`,
      [input.campaignId, userId]
    );
    const total = Number(countRes.rows[0]?.count ?? 0);
    const today = Number(countRes.rows[0]?.today ?? 0);
    if (total >= campaign.budget || today >= AD_FREQUENCY_CAP_PER_DAY) {
      await client.query("COMMIT");
      return { recorded: false, counted: false };
    }

    await client.query(
      `INSERT INTO ad_impressions (campaign_id, post_id, user_id)
       VALUES ($1, $2, $3)`,
      [input.campaignId, input.postId, userId]
    );
    await client.query("COMMIT");
    return { recorded: true, counted: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function recordAdClick(
  userId: string,
  input: AdPostImpressionInput
): Promise<AdEventResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await assertDeliverable(client, userId, input);

    const existing = await client.query<{ id: string }>(
      `SELECT id FROM ad_clicks
       WHERE user_id = $1 AND campaign_id = $2
         AND clicked_at >= date_trunc('day', NOW())`,
      [userId, input.campaignId]
    );
    if (existing.rows.length > 0) {
      await client.query("COMMIT");
      return { recorded: false, counted: false };
    }

    await client.query(
      `INSERT INTO ad_clicks (campaign_id, post_id, user_id)
       VALUES ($1, $2, $3)`,
      [input.campaignId, input.postId, userId]
    );
    await client.query("COMMIT");
    return { recorded: true, counted: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
