import type { PoolClient } from "pg";
import {
  creditWalletRefund,
  settlePendingDebitsByReference,
} from "../wallet/wallet.service";

/** 1 budget unit (BDT) expressed in integer poisha. */
export const BUDGET_POISHA_PER_UNIT = 100;

export function budgetToPoisha(budget: number): number {
  return budget * BUDGET_POISHA_PER_UNIT;
}

/**
 * Refunds the remaining unspent portion of a campaign's wallet charges
 * (ad debits minus refunds already issued minus served impressions) and
 * marks any still-pending debits as rejected.
 */
export async function refundUnsettledAdCharges(
  client: PoolClient,
  advertiserId: string,
  campaignId: string,
  spentImpressions = 0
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
  const spentPoisha = Math.max(0, Math.floor(spentImpressions)) * BUDGET_POISHA_PER_UNIT;
  const refundablePoisha = Math.max(0, netChargePoisha - spentPoisha);

  if (refundablePoisha > 0) {
    await creditWalletRefund(client, {
      userId: advertiserId,
      amountPoisha: refundablePoisha,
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

/**
 * Refunds any live (pending, active, or paused) ad campaigns attached to a post
 * before the post itself is deleted (which cascades to delete ad_campaigns).
 */
export async function refundLiveCampaignsForPost(
  client: PoolClient,
  postId: string
): Promise<void> {
  const res = await client.query<{
    id: string;
    advertiser_id: string;
  }>(
    `SELECT id, advertiser_id
     FROM ad_campaigns
     WHERE post_id = $1
       AND status IN ('pending', 'active', 'paused')
     FOR UPDATE`,
    [postId]
  );

  for (const row of res?.rows ?? []) {
    const impRes = await client.query<{ impressions: string | number }>(
      `SELECT COUNT(*)::int AS impressions
       FROM ad_impressions
       WHERE campaign_id = $1`,
      [row.id]
    );
    await refundUnsettledAdCharges(
      client,
      row.advertiser_id,
      row.id,
      Number(impRes?.rows?.[0]?.impressions ?? 0)
    );
  }
}
