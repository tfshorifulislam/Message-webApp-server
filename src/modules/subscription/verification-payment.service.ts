import { pool, query, withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import { listDepositPaymentMethods } from "../wallet/wallet.deposit.service";
import type { DepositPaymentMethodInfo } from "../wallet/wallet.deposit.types";
import { toPoisha } from "../wallet/wallet.service";
import type {
  CreateVerificationPaymentInput,
  PaginatedVerificationPaymentRequests,
  VerificationPaymentRequest,
} from "./verification-payment.types";

/**
 * Monthly Verified Profile payments via the existing bKash/Nagad
 * infrastructure (`payment_method_configs` receiver numbers/instructions,
 * same manual-verification model as wallet deposits).
 *
 * A verification payment request is only a *claim* that ৳150 was sent:
 * creating one stores a `pending` row and NEVER activates verification.
 * A Super Admin verifies the transaction against the actual bKash/Nagad
 * account and approves/rejects it via `approveVerificationPayment` /
 * `rejectVerificationPayment` below (internal services — intentionally
 * not routed yet; callers MUST enforce Super Admin authorization before
 * invoking). Approval extends `users.verified_until` by 30 days
 * atomically with the status change (request, subscription and user rows
 * locked), so a transaction can activate verification only once and an
 * early renewal never loses remaining validity.
 */

export const VERIFICATION_PAYMENT_AMOUNT_POISHA = 150 * 100;
const VERIFICATION_DAYS = 30;

export async function listVerificationPaymentMethods(): Promise<
  DepositPaymentMethodInfo[]
> {
  return listDepositPaymentMethods();
}

interface VerificationPaymentRow {
  id: string;
  user_id: string;
  amount_poisha: string | number;
  payment_method: VerificationPaymentRequest["paymentMethod"];
  transaction_id: string;
  status: VerificationPaymentRequest["status"];
  rejection_reason: string | null;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const VERIFICATION_PAYMENT_SELECT = `
  id, user_id, amount_poisha, payment_method, transaction_id, status,
  rejection_reason, verified_at, created_at, updated_at
`;

function mapVerificationPaymentRow(
  row: VerificationPaymentRow
): VerificationPaymentRequest {
  return {
    id: row.id,
    amount: Number(row.amount_poisha) / 100,
    amountPoisha: Number(row.amount_poisha),
    paymentMethod: row.payment_method,
    transactionId: row.transaction_id,
    status: row.status,
    rejectionReason: row.rejection_reason,
    verifiedAt: row.verified_at ? row.verified_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Same normalization as wallet deposits: whitespace removed, uppercased,
 * then 6–64 chars of letters/digits/dashes.
 */
function normalizeTransactionId(raw: string): string {
  const normalized = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z0-9-]{6,64}$/.test(normalized)) {
    throw new AppError(
      "Enter a valid transaction ID",
      400,
      "INVALID_TRANSACTION_ID"
    );
  }
  return normalized;
}

function duplicateTransactionError(): AppError {
  return new AppError(
    "This transaction ID has already been submitted. Each transaction can only be used once.",
    409,
    "DUPLICATE_TRANSACTION_ID"
  );
}

/**
 * Creates a pending verification payment request for the fixed ৳150
 * price. Verification is NOT activated here: activation happens only in
 * `approveVerificationPayment` after the payment is confirmed. The
 * client-sent amount (when present) must equal ৳150; the stored amount
 * is always the server-side price. Transaction IDs are unique across
 * both verification payments and wallet deposits so one bKash/Nagad
 * transaction can never be claimed twice.
 */
export async function createVerificationPaymentRequest(
  userId: string,
  input: CreateVerificationPaymentInput
): Promise<VerificationPaymentRequest> {
  if (input.amount !== undefined) {
    let amountPoisha: number;
    try {
      amountPoisha = toPoisha(input.amount);
    } catch {
      throw new AppError(
        "Verification costs exactly ৳150",
        400,
        "INVALID_VERIFICATION_AMOUNT"
      );
    }
    if (amountPoisha !== VERIFICATION_PAYMENT_AMOUNT_POISHA) {
      throw new AppError(
        "Verification costs exactly ৳150",
        400,
        "INVALID_VERIFICATION_AMOUNT"
      );
    }
  }
  const transactionId = normalizeTransactionId(input.transactionId);

  const configRes = await query<{ is_enabled: boolean; receiver_number: string | null }>(
    `SELECT is_enabled, receiver_number
     FROM payment_method_configs
     WHERE payment_method = $1`,
    [input.paymentMethod]
  );
  const config = configRes.rows[0];
  if (
    !config ||
    !config.is_enabled ||
    !config.receiver_number ||
    config.receiver_number.trim() === ""
  ) {
    throw new AppError(
      "This payment method is temporarily unavailable",
      400,
      "PAYMENT_METHOD_UNAVAILABLE"
    );
  }

  try {
    return await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO payment_transaction_registry (transaction_id, request_type)
         VALUES ($1, 'verification_payment')`,
        [transactionId]
      );
      const res = await client.query<VerificationPaymentRow>(
        `INSERT INTO verification_payment_requests
           (user_id, amount_poisha, payment_method, transaction_id)
         VALUES ($1, $2, $3, $4)
         RETURNING ${VERIFICATION_PAYMENT_SELECT}`,
        [userId, VERIFICATION_PAYMENT_AMOUNT_POISHA, input.paymentMethod, transactionId]
      );
      return mapVerificationPaymentRow(res.rows[0]);
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "23505"
    ) {
      throw duplicateTransactionError();
    }
    throw error;
  }
}

export async function listVerificationPaymentRequests(
  userId: string,
  page: number,
  limit: number
): Promise<PaginatedVerificationPaymentRequests> {
  const offset = (page - 1) * limit;
  const [res, countRes] = await Promise.all([
    query<VerificationPaymentRow>(
      `SELECT ${VERIFICATION_PAYMENT_SELECT}
       FROM verification_payment_requests
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM verification_payment_requests WHERE user_id = $1",
      [userId]
    ),
  ]);
  const total = Number(countRes.rows[0]?.count ?? 0);
  return {
    items: res.rows.map(mapVerificationPaymentRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

export async function getVerificationPaymentRequestById(
  userId: string,
  verificationPaymentRequestId: string
): Promise<VerificationPaymentRequest> {
  const res = await query<VerificationPaymentRow>(
    `SELECT ${VERIFICATION_PAYMENT_SELECT}
     FROM verification_payment_requests
     WHERE id = $1 AND user_id = $2`,
    [verificationPaymentRequestId, userId]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(
      "Verification payment request not found",
      404,
      "VERIFICATION_PAYMENT_NOT_FOUND"
    );
  }
  return mapVerificationPaymentRow(row);
}

/**
 * INTERNAL — Super Admin approval (not routed yet; callers MUST enforce
 * Super Admin authorization before invoking). The admin must have
 * confirmed the ৳150 transfer against the bKash/Nagad account first.
 * Atomically marks the request approved and activates/extends
 * verification exactly once:
 * - still-active verification extends by 30 days from its current
 *   expiry (never losing remaining validity);
 * - expired/absent verification starts a fresh 30-day period from now.
 * `users.verified_until` and `creator_subscriptions.expires_at` are
 * updated together so every status surface agrees.
 */
export async function approveVerificationPayment(
  adminUserId: string,
  verificationPaymentRequestId: string
): Promise<VerificationPaymentRequest> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<VerificationPaymentRow>(
      `SELECT ${VERIFICATION_PAYMENT_SELECT}
       FROM verification_payment_requests
       WHERE id = $1 FOR UPDATE`,
      [verificationPaymentRequestId]
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AppError(
        "Verification payment request not found",
        404,
        "VERIFICATION_PAYMENT_NOT_FOUND"
      );
    }
    if (row.status !== "pending") {
      throw new AppError(
        "Only a pending verification payment can be approved",
        409,
        "VERIFICATION_PAYMENT_NOT_PENDING"
      );
    }

    const now = new Date();
    const subscriptionRes = await client.query<{ expires_at: Date }>(
      "SELECT expires_at FROM creator_subscriptions WHERE user_id = $1 FOR UPDATE",
      [row.user_id]
    );
    const userRes = await client.query<{ verified_until: Date | null }>(
      "SELECT verified_until FROM users WHERE id = $1 FOR UPDATE",
      [row.user_id]
    );
    if (!userRes.rows[0]) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }
    const activeExpiries = [
      subscriptionRes.rows[0]?.expires_at,
      userRes.rows[0].verified_until,
    ].filter(
      (value): value is Date => value instanceof Date && value > now
    );
    const baseExpiry =
      activeExpiries.length > 0
        ? new Date(Math.max(...activeExpiries.map((d) => d.getTime())))
        : now;
    const newExpiry = new Date(
      baseExpiry.getTime() + VERIFICATION_DAYS * 86_400_000
    );

    await client.query("UPDATE users SET verified_until = $2 WHERE id = $1", [
      row.user_id,
      newExpiry,
    ]);
    await client.query(
      `INSERT INTO creator_subscriptions (user_id, plan, expires_at, updated_at)
       VALUES ($1, 'verified_creator', $2, NOW())
       ON CONFLICT (user_id) DO UPDATE
         SET plan = EXCLUDED.plan,
             expires_at = EXCLUDED.expires_at,
             updated_at = NOW()`,
      [row.user_id, newExpiry]
    );

    const updated = await client.query<VerificationPaymentRow>(
      `UPDATE verification_payment_requests
       SET status = 'approved', rejection_reason = NULL,
           verified_by = $2, verified_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING ${VERIFICATION_PAYMENT_SELECT}`,
      [verificationPaymentRequestId, adminUserId]
    );

    await client.query("COMMIT");
    return mapVerificationPaymentRow(updated.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * INTERNAL — Super Admin rejection (not routed yet; see
 * `approveVerificationPayment`). Records the reason shown to the user.
 * Verification is untouched: nothing was ever activated for a pending
 * request.
 */
export async function rejectVerificationPayment(
  adminUserId: string,
  verificationPaymentRequestId: string,
  reason: string
): Promise<VerificationPaymentRequest> {
  const cleanedReason = reason.trim().slice(0, 500);
  if (!cleanedReason) {
    throw new AppError(
      "A rejection reason is required",
      400,
      "INVALID_REJECTION_REASON"
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<VerificationPaymentRow>(
      `SELECT ${VERIFICATION_PAYMENT_SELECT}
       FROM verification_payment_requests
       WHERE id = $1 FOR UPDATE`,
      [verificationPaymentRequestId]
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AppError(
        "Verification payment request not found",
        404,
        "VERIFICATION_PAYMENT_NOT_FOUND"
      );
    }
    if (row.status !== "pending") {
      throw new AppError(
        "Only a pending verification payment can be rejected",
        409,
        "VERIFICATION_PAYMENT_NOT_PENDING"
      );
    }

    const updated = await client.query<VerificationPaymentRow>(
      `UPDATE verification_payment_requests
       SET status = 'rejected', rejection_reason = $2,
           verified_by = $3, verified_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING ${VERIFICATION_PAYMENT_SELECT}`,
      [verificationPaymentRequestId, cleanedReason, adminUserId]
    );

    await client.query("COMMIT");
    return mapVerificationPaymentRow(updated.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
