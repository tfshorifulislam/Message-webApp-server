import { pool, query, withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import { creditWalletBalance, toPoisha } from "./wallet.service";
import type {
  CreateDepositInput,
  DepositPaymentMethod,
  DepositPaymentMethodInfo,
  DepositRequest,
  PaginatedDepositRequests,
} from "./wallet.deposit.types";

/**
 * Manual bKash/Nagad wallet deposits.
 *
 * A deposit request is only a *claim* that money was sent: creating one
 * stores a `pending` row and NEVER touches the wallet. A Super Admin
 * verifies the transaction against the actual bKash/Nagad account and
 * approves/rejects it via `approveDepositRequest` /
 * `rejectDepositRequest` below (internal services — intentionally not
 * routed until the Super Admin Dashboard ships; callers MUST enforce
 * Super Admin authorization, e.g. `requireAdmin`, before invoking).
 * Approval credits the wallet exactly once with a `deposit` ledger
 * row, atomically with the status change (deposit + wallet rows
 * locked), so a double approval can never double-credit.
 */

const METHOD_LABELS: Record<DepositPaymentMethod, string> = {
  bkash: "bKash",
  nagad: "Nagad",
};

interface PaymentMethodConfigRow {
  payment_method: DepositPaymentMethod;
  receiver_number: string | null;
  account_type: string;
  instructions: string | null;
  min_amount_poisha: string | number | null;
  max_amount_poisha: string | number | null;
  is_enabled: boolean;
}

function mapConfigRow(row: PaymentMethodConfigRow): DepositPaymentMethodInfo {
  return {
    paymentMethod: row.payment_method,
    label: METHOD_LABELS[row.payment_method],
    receiverNumber: row.receiver_number ?? "",
    accountType: row.account_type,
    instructions: row.instructions,
    minAmount:
      row.min_amount_poisha === null ? null : Number(row.min_amount_poisha) / 100,
    maxAmount:
      row.max_amount_poisha === null ? null : Number(row.max_amount_poisha) / 100,
  };
}

/**
 * Returns only payment methods that are enabled AND have a receiver
 * number configured. When nothing is configured the list is empty and
 * the app shows the methods as temporarily unavailable.
 */
export async function listDepositPaymentMethods(): Promise<DepositPaymentMethodInfo[]> {
  const res = await query<PaymentMethodConfigRow>(
    `SELECT payment_method, receiver_number, account_type, instructions,
            min_amount_poisha, max_amount_poisha, is_enabled
     FROM payment_method_configs
     WHERE is_enabled = true
       AND receiver_number IS NOT NULL
       AND TRIM(receiver_number) <> ''
     ORDER BY payment_method ASC`
  );
  return res.rows.map(mapConfigRow);
}

interface DepositRequestRow {
  id: string;
  user_id: string;
  amount_poisha: string | number;
  payment_method: DepositPaymentMethod;
  transaction_id: string;
  status: DepositRequest["status"];
  rejection_reason: string | null;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const DEPOSIT_SELECT = `
  id, user_id, amount_poisha, payment_method, transaction_id, status,
  rejection_reason, verified_at, created_at, updated_at
`;

function mapDepositRow(row: DepositRequestRow): DepositRequest {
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
 * Normalizes a user-supplied transaction ID for storage/uniqueness:
 * removes whitespace and uppercases, so "abc 123" and "ABC123" are the
 * same transaction. Must then be 6–64 chars of letters/digits/dashes.
 */
export function normalizeTransactionId(raw: string): string {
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

/**
 * Creates a pending deposit request. The wallet balance is NOT changed:
 * funds are only credited after Super Admin verification
 * (`approveDepositRequest`). The normalized transaction ID is globally
 * unique across bKash and Nagad (DB unique constraint; 23505 → 409).
 */
export async function createDepositRequest(
  userId: string,
  input: CreateDepositInput
): Promise<DepositRequest> {
  const amountPoisha = toPoisha(input.amount);
  if (amountPoisha <= 0) {
    throw new AppError(
      "Amount must be greater than zero",
      400,
      "INVALID_AMOUNT"
    );
  }
  const transactionId = normalizeTransactionId(input.transactionId);

  const configRes = await query<PaymentMethodConfigRow>(
    `SELECT payment_method, receiver_number, account_type, instructions,
            min_amount_poisha, max_amount_poisha, is_enabled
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
  if (
    config.min_amount_poisha !== null &&
    amountPoisha < Number(config.min_amount_poisha)
  ) {
    throw new AppError(
      `Minimum deposit is ৳${Number(config.min_amount_poisha) / 100}`,
      400,
      "AMOUNT_BELOW_MINIMUM"
    );
  }
  if (
    config.max_amount_poisha !== null &&
    amountPoisha > Number(config.max_amount_poisha)
  ) {
    throw new AppError(
      `Maximum deposit is ৳${Number(config.max_amount_poisha) / 100}`,
      400,
      "AMOUNT_ABOVE_MAXIMUM"
    );
  }

  try {
    return await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO payment_transaction_registry (transaction_id, request_type)
         VALUES ($1, 'wallet_deposit')`,
        [transactionId]
      );
      const res = await client.query<DepositRequestRow>(
        `INSERT INTO wallet_deposit_requests
           (user_id, amount_poisha, payment_method, transaction_id)
         VALUES ($1, $2, $3, $4)
         RETURNING ${DEPOSIT_SELECT}`,
        [userId, amountPoisha, input.paymentMethod, transactionId]
      );
      return mapDepositRow(res.rows[0]);
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error as { code?: unknown }).code === "23505"
    ) {
      throw new AppError(
        "This transaction ID has already been submitted. Each transaction can only be used once.",
        409,
        "DUPLICATE_TRANSACTION_ID"
      );
    }
    throw error;
  }
}

export async function listDepositRequests(
  userId: string,
  page: number,
  limit: number
): Promise<PaginatedDepositRequests> {
  const offset = (page - 1) * limit;
  const [res, countRes] = await Promise.all([
    query<DepositRequestRow>(
      `SELECT ${DEPOSIT_SELECT}
       FROM wallet_deposit_requests
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM wallet_deposit_requests WHERE user_id = $1",
      [userId]
    ),
  ]);
  const total = Number(countRes.rows[0]?.count ?? 0);
  return {
    items: res.rows.map(mapDepositRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

export async function getDepositRequestById(
  userId: string,
  depositRequestId: string
): Promise<DepositRequest> {
  const res = await query<DepositRequestRow>(
    `SELECT ${DEPOSIT_SELECT}
     FROM wallet_deposit_requests
     WHERE id = $1 AND user_id = $2`,
    [depositRequestId, userId]
  );
  const row = res.rows[0];
  if (!row) {
    // Includes requests owned by someone else: never leak existence.
    throw new AppError(
      "Deposit request not found",
      404,
      "DEPOSIT_REQUEST_NOT_FOUND"
    );
  }
  return mapDepositRow(row);
}

/**
 * INTERNAL — Super Admin approval (not routed yet; the Super Admin
 * Dashboard will call this behind `requireAdmin`). Verifies nothing
 * about the external transfer itself — the admin must have checked the
 * TrxID against the bKash/Nagad account first. Atomically marks the
 * request approved and credits the wallet exactly once: the deposit
 * row is locked `FOR UPDATE`, so a second approval attempt sees a
 * non-pending status and fails instead of double-crediting.
 */
export async function approveDepositRequest(
  adminUserId: string,
  depositRequestId: string
): Promise<DepositRequest> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<DepositRequestRow>(
      `SELECT ${DEPOSIT_SELECT}
       FROM wallet_deposit_requests
       WHERE id = $1 FOR UPDATE`,
      [depositRequestId]
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AppError(
        "Deposit request not found",
        404,
        "DEPOSIT_REQUEST_NOT_FOUND"
      );
    }
    if (row.status !== "pending") {
      throw new AppError(
        "Only a pending deposit request can be approved",
        409,
        "DEPOSIT_REQUEST_NOT_PENDING"
      );
    }

    const credit = await creditWalletBalance(client, {
      userId: row.user_id,
      amountPoisha: Number(row.amount_poisha),
      category: "deposit",
      title: `Wallet deposit · ${METHOD_LABELS[row.payment_method]}`,
      referenceId: row.id,
      method: row.payment_method,
    });
    void credit;

    const updated = await client.query<DepositRequestRow>(
      `UPDATE wallet_deposit_requests
       SET status = 'approved', rejection_reason = NULL,
           verified_by = $2, verified_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING ${DEPOSIT_SELECT}`,
      [depositRequestId, adminUserId]
    );

    await client.query("COMMIT");
    return mapDepositRow(updated.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * INTERNAL — Super Admin rejection (not routed yet; see
 * `approveDepositRequest`). Records the reason shown to the user.
 * The wallet is untouched: no credit was ever made for a pending
 * request, so there is nothing to reverse.
 */
export async function rejectDepositRequest(
  adminUserId: string,
  depositRequestId: string,
  reason: string
): Promise<DepositRequest> {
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
    const existing = await client.query<DepositRequestRow>(
      `SELECT ${DEPOSIT_SELECT}
       FROM wallet_deposit_requests
       WHERE id = $1 FOR UPDATE`,
      [depositRequestId]
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AppError(
        "Deposit request not found",
        404,
        "DEPOSIT_REQUEST_NOT_FOUND"
      );
    }
    if (row.status !== "pending") {
      throw new AppError(
        "Only a pending deposit request can be rejected",
        409,
        "DEPOSIT_REQUEST_NOT_PENDING"
      );
    }

    const updated = await client.query<DepositRequestRow>(
      `UPDATE wallet_deposit_requests
       SET status = 'rejected', rejection_reason = $2,
           verified_by = $3, verified_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING ${DEPOSIT_SELECT}`,
      [depositRequestId, cleanedReason, adminUserId]
    );

    await client.query("COMMIT");
    return mapDepositRow(updated.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
