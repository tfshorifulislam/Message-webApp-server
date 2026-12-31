import type { PoolClient } from "pg";
import { pool, query, withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  applyPendingLoveOverlay,
  mapAndSignStatusRow,
  runWithLoveReadConsistency,
  type StatusRow,
} from "../statuses/statuses.service";
import type { StatusType } from "../statuses/statuses.types";
import {
  creditWalletRefund,
  debitWalletBalance,
  settlePendingDebitsByReference,
} from "../wallet/wallet.service";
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
 * Campaigns are created in `pending` review state and are never
 * delivered until an admin approves them (status `active`). `budget`
 * is denominated in BDT units (minimum ৳100) and is charged to the
 * advertiser's wallet at creation (1 budget unit = ৳1 = 100 poisha):
 * the charge, a pending `ad_campaign` wallet debit referencing the
 * campaign, and the campaign insert all commit atomically under the
 * wallet row lock, so insufficient-balance or duplicate creations can
 * never deduct money or leave a campaign behind. The debit settles to
 * `completed` on admin approval and is refunded when a pending
 * campaign is rejected or cancelled. `budget` also remains the
 * maximum number of sponsored impressions the campaign may be served
 * (existing delivery semantics). Delivery eligibility (schedule,
 * budget, per-viewer frequency caps, blocks/hides) is enforced here
 * and reused by the personalized feed — sponsored items are inserted
 * into the organic ranking, never replacing it, and are tracked in
 * ad_impressions / ad_clicks separately from organic feed metrics.
 */

export const MIN_AD_BUDGET = 100;
export const MIN_AD_BUDGET_MESSAGE = "Minimum ad budget is ৳100.";
export const MAX_AD_BUDGET = 100000;
/** 1 budget unit (BDT) expressed in integer poisha. */
const BUDGET_POISHA_PER_UNIT = 100;

function budgetToPoisha(budget: number): number {
  return budget * BUDGET_POISHA_PER_UNIT;
}

/** Backend minimum-budget gate (also re-checked inside transactions). */
function assertMinimumAdBudget(budget: number): void {
  if (!Number.isSafeInteger(budget) || budget < MIN_AD_BUDGET) {
    throw new AppError(MIN_AD_BUDGET_MESSAGE, 400, "MIN_AD_BUDGET");
  }
}

/**
 * Refunds the not-yet-settled portion of a campaign's wallet charges
 * (ad debits minus refunds already issued, e.g. budget decreases) and
 * marks its pending debits rejected. Legacy campaigns created before
 * wallet charging have no debits and are unaffected.
 */
async function refundUnsettledAdCharges(
  client: PoolClient,
  advertiserId: string,
  campaignId: string
): Promise<void> {
  const res = await client.query<{ debits: string | number; refunds: string | number }>(
    `SELECT
       COALESCE(SUM(amount_poisha) FILTER (
         WHERE kind = 'debit' AND category = 'ad_campaign'), 0) AS debits,
       COALESCE(SUM(amount_poisha) FILTER (
         WHERE kind = 'credit' AND category = 'refund'), 0) AS refunds
     FROM wallet_transactions
     WHERE reference_id = $1::uuid AND user_id = $2`,
    [campaignId, advertiserId]
  );
  const netChargePoisha = Math.max(
    0,
    Number(res.rows[0]?.debits ?? 0) - Number(res.rows[0]?.refunds ?? 0)
  );
  if (netChargePoisha > 0) {
    await creditWalletRefund(client, {
      userId: advertiserId,
      amountPoisha: netChargePoisha,
      title: "Ad campaign refund",
      referenceId: campaignId,
    });
  }
  await settlePendingDebitsByReference(
    client,
    campaignId,
    "ad_campaign",
    "rejected"
  );
}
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

  // Fail fast on an invalid minimum before opening the transaction;
  // the authoritative check runs again inside it below.
  assertMinimumAdBudget(input.budget);

  try {
    return await withTransaction(async (client) => {
      const postRes = await client.query<{
        deleted_at: Date | null;
        visibility: string;
      }>(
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

      const liveRes = await client.query<{ id: string }>(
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

      // Minimum-budget gate inside the transaction.
      assertMinimumAdBudget(input.budget);

      const res = await client.query<AdCampaignRow>(
        `INSERT INTO ad_campaigns (advertiser_id, post_id, budget, start_at, end_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, advertiser_id, post_id, budget, start_at, end_at,
           status, reviewed_by, reviewed_at, created_at, updated_at,
           0 AS impressions, 0 AS clicks`,
        [userId, input.postId, input.budget, startAt, endAt]
      );
      const campaign = res.rows[0];

      // Charge the wallet atomically in the same transaction: locks the
      // wallet row FOR UPDATE, rejects insufficient balances, deducts
      // the full budget and writes the pending debit ledger row
      // referencing this campaign. Any failure rolls back the insert
      // above, so rejected requests create no campaign and deduct
      // nothing (retries/duplicates cannot double-charge).
      await debitWalletBalance(client, {
        userId,
        amountPoisha: budgetToPoisha(input.budget),
        category: "ad_campaign",
        title: "Ad campaign",
        referenceId: campaign.id,
        status: "pending",
      });

      return mapCampaignRow(campaign);
    });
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
  return withTransaction(async (client) => {
    const lockRes = await client.query<AdCampaignRow>(
      `SELECT ${CAMPAIGN_COLUMNS} FROM ad_campaigns c
       WHERE c.id = $1
       FOR UPDATE OF c`,
      [campaignId]
    );
    const row = lockRes.rows[0] ?? null;
    if (!row || (row.advertiser_id !== requesterId && !isAdmin)) {
      throw new AppError("Campaign not found", 404, "NOT_FOUND");
    }
    const current = effectiveStatus(row);

    let nextStatus = row.status;
    let reviewed = false;
    let settleOnApprove = false;
    let refundOnReject = false;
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
        refundOnReject = true;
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
          settleOnApprove = true;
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
      assertMinimumAdBudget(input.budget);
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

    // Budget changes move money atomically with the campaign update:
    // increases charge the delta (wallet-locked balance check applies),
    // decreases refund the delta. Failures roll back the whole update.
    const budgetDeltaPoisha =
      budgetToPoisha(nextBudget) - budgetToPoisha(row.budget);
    if (budgetDeltaPoisha > 0) {
      await debitWalletBalance(client, {
        userId: row.advertiser_id,
        amountPoisha: budgetDeltaPoisha,
        category: "ad_campaign",
        title: "Ad campaign",
        referenceId: campaignId,
        status: row.status === "pending" ? "pending" : "completed",
      });
    } else if (budgetDeltaPoisha < 0) {
      await creditWalletRefund(client, {
        userId: row.advertiser_id,
        amountPoisha: -budgetDeltaPoisha,
        title: "Ad campaign budget refund",
        referenceId: campaignId,
      });
    }

    if (refundOnReject) {
      await refundUnsettledAdCharges(client, row.advertiser_id, campaignId);
    } else if (settleOnApprove) {
      await settlePendingDebitsByReference(
        client,
        campaignId,
        "ad_campaign",
        "completed"
      );
    }

    const res = await client.query<AdCampaignRow>(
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
  });
}

export async function cancelAdCampaign(
  requesterId: string,
  isAdmin: boolean,
  campaignId: string
): Promise<AdCampaign> {
  return withTransaction(async (client) => {
    const lockRes = await client.query<AdCampaignRow>(
      `SELECT ${CAMPAIGN_COLUMNS} FROM ad_campaigns c
       WHERE c.id = $1
       FOR UPDATE OF c`,
      [campaignId]
    );
    const row = lockRes.rows[0] ?? null;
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
    // Cancelling a never-approved campaign refunds its reserved wallet
    // charge; charges for approved campaigns are already settled.
    if (row.status === "pending") {
      await refundUnsettledAdCharges(client, row.advertiser_id, campaignId);
    }
    const res = await client.query<AdCampaignRow>(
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
  });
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
  return runWithLoveReadConsistency(async () => {
    const [res, countRes] = await Promise.all([
      query<StatusRow & { reacted_by_me: boolean; has_live_campaign: boolean }>(
        `SELECT
           s.id, s.user_id, s.type, s.text_content, s.background_color,
           s.image_public_id, s.image_url, s.image_mime_type,
           s.image_byte_size, s.video_public_id, s.video_preview_public_id, s.video_url,
           s.video_mime_type, s.video_byte_size, s.video_duration_seconds,
           s.video_width, s.video_height, s.audio_public_id, s.audio_url,
           s.audio_mime_type, s.audio_byte_size, s.audio_duration_seconds,
           s.audio_waveform, s.visibility, s.created_at,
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
    const mapped = await Promise.all(
      res.rows.map(async (row) => ({
        ...(await mapAndSignStatusRow(row)),
        hasLiveCampaign: Boolean(row.has_live_campaign),
      }))
    );
    const items = await applyPendingLoveOverlay(mapped, userId);
    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  });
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
  s.video_preview_public_id,
  s.video_url,
  s.video_mime_type,
  s.video_byte_size,
  s.video_duration_seconds,
  s.video_width,
  s.video_height,
  s.audio_public_id,
  s.audio_url,
  s.audio_mime_type,
  s.audio_byte_size,
  s.audio_duration_seconds,
  s.audio_waveform,
  s.visibility,
  s.space_id,
  sp.name AS space_name,
  s.created_at,
  u.name AS author_name,
  u.username AS author_username,
  u.avatar_url AS author_avatar_url,
  u.is_verified AS author_is_verified,
  u.verified_until AS author_verified_until,
  (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
  s.comment_count,
  ($1::uuid IS NOT NULL AND EXISTS (
    SELECT 1 FROM status_reactions sr2
    WHERE sr2.status_id = s.id AND sr2.user_id = $1::uuid
  )) AS reacted_by_me,
  ($1::uuid IS NOT NULL AND EXISTS (
    SELECT 1 FROM saved_posts sp
    WHERE sp.status_id = s.id AND sp.user_id = $1::uuid
  )) AS saved_by_me,
  (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = s.id) AS repost_count,
  ($1::uuid IS NOT NULL AND EXISTS (
    SELECT 1 FROM reposts rp2
    WHERE rp2.status_id = s.id AND rp2.user_id = $1::uuid
  )) AS reposted_by_me`;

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
    type?: StatusType;
    excludeStatusIds?: string[];
    excludeCampaignIds?: string[];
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
  const excludeCampaignCondition =
    options.excludeCampaignIds && options.excludeCampaignIds.length > 0
      ? `AND c.id <> ALL($${params.push(options.excludeCampaignIds)}::uuid[])`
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
     LEFT JOIN spaces sp ON sp.id = s.space_id
     WHERE c.status = 'active'
       AND c.start_at <= NOW() AND c.end_at > NOW()
       AND c.advertiser_id <> $1
       AND s.user_id <> $1
       AND s.deleted_at IS NULL
       AND s.visibility = 'public'
       AND (s.type <> 'video' OR s.video_url IS NOT NULL)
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
       ${excludeCampaignCondition}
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
       AND (s.type <> 'video' OR s.video_url IS NOT NULL)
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
