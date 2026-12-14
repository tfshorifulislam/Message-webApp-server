import { pool, query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  debitWalletBalance,
  type WalletDebitInput,
} from "../wallet/wallet.service";
import type { WalletTransactionCategory } from "../wallet/wallet.types";
import type {
  PurchaseSubscriptionResult,
  SubscriptionPlan,
  SubscriptionPlanInfo,
  SubscriptionStatus,
  SubscriptionStatusResult,
} from "./subscription.types";

const SUBSCRIPTION_PLAN: SubscriptionPlan = "verified_creator";
const SUBSCRIPTION_AMOUNT_BDT = 150;
const SUBSCRIPTION_DAYS = 30;
const SUBSCRIPTION_TITLE = "Verified Creator Subscription";

const SUBSCRIPTION_CATEGORY: WalletTransactionCategory = "subscription";

interface SubscriptionRow {
  id: string;
  user_id: string;
  plan: SubscriptionPlan;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
}

interface WalletRow {
  id: string;
  user_id: string;
  balance_poisha: string | number;
}

/**
 * The `verified_creator` plan: ৳150 for 30 days, paid from the wallet.
 */
export function getSubscriptionPlan(): SubscriptionPlanInfo {
  return {
    plan: SUBSCRIPTION_PLAN,
    label: "Verified Creator",
    amount: SUBSCRIPTION_AMOUNT_BDT,
    amountPoisha: SUBSCRIPTION_AMOUNT_BDT * 100,
    days: SUBSCRIPTION_DAYS,
    currency: "BDT",
  };
}

export async function getSubscriptionStatus(
  userId: string
): Promise<SubscriptionStatusResult> {
  const res = await query<SubscriptionRow>(
    `SELECT id, user_id, plan, expires_at, created_at, updated_at
     FROM creator_subscriptions WHERE user_id = $1`,
    [userId]
  );
  const row = res.rows[0];
  if (!row) {
    return {
      plan: null,
      status: "expired",
      expiresAt: null,
      isActive: false,
      daysRemaining: 0,
    };
  }

  const now = new Date();
  const expiresAt = row.expires_at;
  const isActive = expiresAt > now;
  const status: SubscriptionStatus = isActive ? "active" : "expired";
  const daysRemaining = isActive
    ? Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / 86_400_000))
    : 0;

  return {
    plan: row.plan,
    status,
    expiresAt: expiresAt.toISOString(),
    isActive,
    daysRemaining,
  };
}

/**
 * Purchases (or renews) the Verified Creator subscription atomically:
 * locks the wallet row (`SELECT ... FOR UPDATE`), rejects insufficient
 * balances, debits ৳150, and creates/extends the subscription inside the
 * same PostgreSQL transaction. The wallet row lock serializes concurrent
 * purchases so the balance can never go negative and no double-charge can
 * race through. A still-active subscription is extended by 30 days from
 * its current expiry; an expired subscription starts a fresh 30-day term.
 * Subscription status is computed against backend UTC `now()` on every
 * read, so expiry is automatic and never relies on client state.
 */
export async function purchaseSubscription(
  userId: string
): Promise<PurchaseSubscriptionResult> {
  const amountPoisha = SUBSCRIPTION_AMOUNT_BDT * 100;
  const now = new Date();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Ensure the wallet exists and lock its row so concurrent purchases
    // for this user serialize and the balance can never go negative.
    await client.query(
      `INSERT INTO wallets (user_id) VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
    const lockedWallet = await client.query<WalletRow>(
      "SELECT id, user_id, balance_poisha FROM wallets WHERE user_id = $1 FOR UPDATE",
      [userId]
    );
    const currentBalance = Number(lockedWallet.rows[0]?.balance_poisha ?? 0);
    if (amountPoisha > currentBalance) {
      await client.query("ROLLBACK");
      throw new AppError(
        "Insufficient wallet balance. Please add money to your wallet.",
        400,
        "INSUFFICIENT_BALANCE"
      );
    }

    // Lock the subscription row so renewal/extension is serialized.
    const existing = await client.query<SubscriptionRow>(
      `SELECT id, user_id, plan, expires_at, created_at, updated_at
       FROM creator_subscriptions WHERE user_id = $1 FOR UPDATE`,
      [userId]
    );
    const row = existing.rows[0];
    const isCurrentlyActive = Boolean(row) && row.expires_at > now;
    const baseExpiry = isCurrentlyActive ? row.expires_at : now;
    const newExpiry = new Date(
      baseExpiry.getTime() + SUBSCRIPTION_DAYS * 86_400_000
    );

    if (!row) {
      // Seed a non-active row so the upsert below always targets a real row.
      await client.query(
        `INSERT INTO creator_subscriptions (user_id, plan, expires_at)
         VALUES ($1, $2, NOW() - INTERVAL '1 day')`,
        [userId, SUBSCRIPTION_PLAN]
      );
    }

    await client.query(
      `INSERT INTO creator_subscriptions
        (user_id, plan, expires_at, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET plan = EXCLUDED.plan,
             expires_at = EXCLUDED.expires_at,
             updated_at = NOW()`,
      [userId, SUBSCRIPTION_PLAN, newExpiry]
    );

    const debitInput: WalletDebitInput = {
      userId,
      amountPoisha,
      category: SUBSCRIPTION_CATEGORY,
      title: SUBSCRIPTION_TITLE,
      referenceId: null,
    };
    const debit = await debitWalletBalance(client, debitInput);

    await client.query("COMMIT");

    return {
      status: "active",
      expiresAt: newExpiry.toISOString(),
      balance: (currentBalance - amountPoisha) / 100,
      balancePoisha: currentBalance - amountPoisha,
      transactionId: debit.transactionId,
      isRenewal: isCurrentlyActive,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    if (error instanceof AppError) {
      throw error;
    }
    throw error;
  } finally {
    client.release();
  }
}
