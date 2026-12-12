import type { PoolClient } from "pg";
import { pool, query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import type {
  AdminCreditInput,
  SubmitWithdrawalInput,
  WalletSummary,
  WalletTransaction,
  WithdrawalMethod,
  WithdrawalRequest,
  WithdrawalStatus,
} from "./wallet.types";

/**
 * Wallet ledger.
 *
 * Balances are integer poisha in `wallets.balance_poisha`; every change
 * is a `wallet_transactions` ledger row written in the same database
 * transaction, with the wallet row locked (`SELECT ... FOR UPDATE`)
 * so concurrent withdrawals/credits can never double-spend or race.
 * Withdrawals deduct immediately and remain `pending` until an admin
 * approves (transaction completed) or rejects (amount refunded).
 * The only credit path today is admin disbursement (operations payout
 * of earnings) — no payment-purchase rail exists, so `Add` money is
 * UI-only in the app until one is integrated.
 */

export const MIN_WITHDRAWAL_POISHA = 500 * 100;
const MAX_WITHDRAWAL_POISHA = 1000000 * 100;

const METHOD_LABELS: Record<WithdrawalMethod, string> = {
  bkash: "bKash",
  nagad: "Nagad",
  bank: "Bank",
};

function toPoisha(amountBdt: number): number {
  if (!Number.isFinite(amountBdt)) {
    throw new AppError("Invalid amount", 400, "INVALID_AMOUNT");
  }
  const poisha = Math.round(amountBdt * 100);
  if (Math.abs(amountBdt * 100 - poisha) > 0.001) {
    throw new AppError(
      "Amount must have at most 2 decimal places",
      400,
      "INVALID_AMOUNT"
    );
  }
  return poisha;
}

function maskAccount(accountNumber: string): string {
  const digits = accountNumber.replace(/[\s-]/g, "");
  const last4 = digits.slice(-4);
  return `****${last4}`;
}

function validateAccountNumber(method: WithdrawalMethod, raw: string): string {
  const cleaned = raw.replace(/[\s-]/g, "");
  if (method === "bkash" || method === "nagad") {
    if (!/^01\d{9}$/.test(cleaned)) {
      throw new AppError(
        "Enter a valid 11-digit mobile account number",
        400,
        "INVALID_ACCOUNT"
      );
    }
  } else if (!/^[A-Za-z0-9]{8,30}$/.test(cleaned)) {
    throw new AppError(
      "Enter a valid bank account number",
      400,
      "INVALID_ACCOUNT"
    );
  }
  return cleaned;
}

interface WalletRow {
  id: string;
  user_id: string;
  balance_poisha: string | number;
}

async function ensureWallet(
  client: PoolClient,
  userId: string
): Promise<WalletRow> {
  await client.query(
    `INSERT INTO wallets (user_id) VALUES ($1)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId]
  );
  const res = await client.query<WalletRow>(
    "SELECT id, user_id, balance_poisha FROM wallets WHERE user_id = $1",
    [userId]
  );
  return res.rows[0];
}

function toSummary(balancePoisha: number): WalletSummary {
  return {
    balancePoisha,
    balance: balancePoisha / 100,
    currency: "BDT",
  };
}

export async function getWalletSummary(userId: string): Promise<WalletSummary> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const wallet = await ensureWallet(client, userId);
    await client.query("COMMIT");
    return toSummary(Number(wallet.balance_poisha));
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

interface WalletTransactionRow {
  id: string;
  kind: WalletTransaction["kind"];
  category: WalletTransaction["category"];
  title: string;
  amount_poisha: string | number;
  balance_after_poisha: string | number;
  status: WalletTransaction["status"];
  method: WithdrawalMethod | null;
  account_masked: string | null;
  note: string | null;
  created_at: Date;
}

function mapTransactionRow(row: WalletTransactionRow): WalletTransaction {
  return {
    id: row.id,
    kind: row.kind,
    category: row.category,
    title: row.title,
    amount: Number(row.amount_poisha) / 100,
    amountPoisha: Number(row.amount_poisha),
    balanceAfter: Number(row.balance_after_poisha) / 100,
    status: row.status,
    method: row.method,
    accountMasked: row.account_masked,
    note: row.note,
    createdAt: row.created_at.toISOString(),
  };
}

export async function listWalletTransactions(
  userId: string,
  page: number,
  limit: number
): Promise<{
  items: WalletTransaction[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}> {
  const offset = (page - 1) * limit;
  const [res, countRes] = await Promise.all([
    query<WalletTransactionRow>(
      `SELECT id, kind, category, title, amount_poisha,
              balance_after_poisha, status, method, account_masked, note,
              created_at
       FROM wallet_transactions
       WHERE user_id = $1
       ORDER BY created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    ),
    query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM wallet_transactions WHERE user_id = $1",
      [userId]
    ),
  ]);
  const total = Number(countRes.rows[0]?.count ?? 0);
  return {
    items: res.rows.map(mapTransactionRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

interface WithdrawalRow {
  id: string;
  user_id: string;
  method: WithdrawalMethod;
  amount_poisha: string | number;
  status: WithdrawalStatus;
  account_number: string;
  reviewed_at: Date | null;
  created_at: Date;
}

function mapWithdrawalRow(row: WithdrawalRow): WithdrawalRequest {
  return {
    id: row.id,
    method: row.method,
    amount: Number(row.amount_poisha) / 100,
    amountPoisha: Number(row.amount_poisha),
    status: row.status,
    accountMasked: maskAccount(row.account_number),
    reviewedAt: row.reviewed_at ? row.reviewed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Creates a withdrawal request and deducts the amount immediately,
 * atomically. The wallet row lock serializes concurrent requests so
 * the balance can never go negative or be double-spent.
 */
export async function submitWithdrawal(
  userId: string,
  input: SubmitWithdrawalInput
): Promise<{ withdrawal: WithdrawalRequest; balance: number; balancePoisha: number }> {
  const amountPoisha = toPoisha(input.amount);
  if (amountPoisha < MIN_WITHDRAWAL_POISHA) {
    throw new AppError(
      "Minimum withdrawal is ৳500",
      400,
      "MIN_WITHDRAWAL"
    );
  }
  if (amountPoisha > MAX_WITHDRAWAL_POISHA) {
    throw new AppError("Amount is too large", 400, "INVALID_AMOUNT");
  }
  const accountNumber = validateAccountNumber(input.method, input.accountNumber);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const wallet = await ensureWallet(client, userId);
    const locked = await client.query<{ balance_poisha: string | number }>(
      "SELECT balance_poisha FROM wallets WHERE id = $1 FOR UPDATE",
      [wallet.id]
    );
    const currentBalance = Number(locked.rows[0].balance_poisha);
    if (amountPoisha > currentBalance) {
      throw new AppError("Insufficient balance", 400, "INSUFFICIENT_BALANCE");
    }
    const balanceAfter = currentBalance - amountPoisha;

    await client.query(
      "UPDATE wallets SET balance_poisha = $2, updated_at = NOW() WHERE id = $1",
      [wallet.id, balanceAfter]
    );

    const withdrawalRes = await client.query<WithdrawalRow>(
      `INSERT INTO withdrawal_requests
         (user_id, wallet_id, method, amount_poisha, account_number)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, method, amount_poisha, status, account_number,
         reviewed_at, created_at`,
      [userId, wallet.id, input.method, amountPoisha, accountNumber]
    );
    const withdrawal = withdrawalRes.rows[0];

    const txnRes = await client.query<{ id: string }>(
      `INSERT INTO wallet_transactions
         (wallet_id, user_id, kind, category, title, amount_poisha,
          balance_after_poisha, status, method, account_masked, reference_id)
       VALUES ($1, $2, 'debit', 'withdrawal', $3, $4, $5, 'pending', $6, $7, $8)
       RETURNING id`,
      [
        wallet.id,
        userId,
        `Withdrawal · ${METHOD_LABELS[input.method]}`,
        amountPoisha,
        balanceAfter,
        input.method,
        maskAccount(accountNumber),
        withdrawal.id,
      ]
    );

    await client.query(
      "UPDATE withdrawal_requests SET transaction_id = $2 WHERE id = $1",
      [withdrawal.id, txnRes.rows[0].id]
    );
    await client.query("COMMIT");

    return {
      withdrawal: mapWithdrawalRow(withdrawal),
      balance: balanceAfter / 100,
      balancePoisha: balanceAfter,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Admin review. Approval completes the pending debit; rejection
 * refunds the amount with a compensating credit ledger row. Both run
 * under the withdrawal + wallet row locks.
 */
export async function reviewWithdrawal(
  adminUserId: string,
  withdrawalId: string,
  status: "approved" | "rejected"
): Promise<WithdrawalRequest> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query<
      WithdrawalRow & { wallet_id: string; transaction_id: string | null }
    >(
      `SELECT id, user_id, wallet_id, transaction_id, method, amount_poisha,
              status, account_number, reviewed_at, created_at
       FROM withdrawal_requests WHERE id = $1 FOR UPDATE`,
      [withdrawalId]
    );
    const row = existing.rows[0];
    if (!row) {
      throw new AppError("Withdrawal not found", 404, "NOT_FOUND");
    }
    if (row.status !== "pending") {
      throw new AppError(
        "Only a pending withdrawal can be reviewed",
        409,
        "WITHDRAWAL_NOT_PENDING"
      );
    }

    const amountPoisha = Number(row.amount_poisha);
    const reviewedRes = await client.query<WithdrawalRow>(
      `UPDATE withdrawal_requests
       SET status = $2, reviewed_by = $3, reviewed_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING id, method, amount_poisha, status, account_number,
         reviewed_at, created_at`,
      [withdrawalId, status, adminUserId]
    );

    if (status === "approved") {
      if (row.transaction_id) {
        await client.query(
          `UPDATE wallet_transactions
           SET status = 'completed', updated_at = NOW() WHERE id = $1`,
          [row.transaction_id]
        );
      }
    } else {
      const walletRes = await client.query<{ balance_poisha: string | number }>(
        "SELECT balance_poisha FROM wallets WHERE id = $1 FOR UPDATE",
        [row.wallet_id]
      );
      const balanceAfter = Number(walletRes.rows[0].balance_poisha) + amountPoisha;
      await client.query(
        "UPDATE wallets SET balance_poisha = $2, updated_at = NOW() WHERE id = $1",
        [row.wallet_id, balanceAfter]
      );
      if (row.transaction_id) {
        await client.query(
          `UPDATE wallet_transactions
           SET status = 'rejected', updated_at = NOW() WHERE id = $1`,
          [row.transaction_id]
        );
      }
      await client.query(
        `INSERT INTO wallet_transactions
           (wallet_id, user_id, kind, category, title, amount_poisha,
            balance_after_poisha, status, method, reference_id)
         VALUES ($1, $2, 'credit', 'refund', 'Withdrawal refund', $3, $4,
                 'completed', $5, $6)`,
        [
          row.wallet_id,
          row.user_id,
          amountPoisha,
          balanceAfter,
          row.method,
          row.id,
        ]
      );
    }

    await client.query("COMMIT");
    return mapWithdrawalRow(reviewedRes.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Credits a wallet (admin disbursement of earnings). This is the only
 * credit path until an automated earnings/payment rail exists.
 */
export async function creditWallet(
  adminUserId: string,
  input: AdminCreditInput
): Promise<{ userId: string; balance: number; balancePoisha: number }> {
  const amountPoisha = toPoisha(input.amount);
  if (amountPoisha <= 0) {
    throw new AppError("Amount must be greater than zero", 400, "INVALID_AMOUNT");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const wallet = await ensureWallet(client, input.userId);
    const locked = await client.query<{ balance_poisha: string | number }>(
      "SELECT balance_poisha FROM wallets WHERE id = $1 FOR UPDATE",
      [wallet.id]
    );
    const balanceAfter = Number(locked.rows[0].balance_poisha) + amountPoisha;
    await client.query(
      "UPDATE wallets SET balance_poisha = $2, updated_at = NOW() WHERE id = $1",
      [wallet.id, balanceAfter]
    );
    const note = input.note?.trim() ? input.note.trim() : null;
    await client.query(
      `INSERT INTO wallet_transactions
         (wallet_id, user_id, kind, category, title, amount_poisha,
          balance_after_poisha, status, note)
       VALUES ($1, $2, 'credit', 'admin_credit', $3, $4, $5, 'completed', $6)`,
      [
        wallet.id,
        input.userId,
        note ? note.slice(0, 120) : "Wallet credit",
        amountPoisha,
        balanceAfter,
        note,
      ]
    );
    await client.query("COMMIT");
    void adminUserId;
    return {
      userId: input.userId,
      balance: balanceAfter / 100,
      balancePoisha: balanceAfter,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
