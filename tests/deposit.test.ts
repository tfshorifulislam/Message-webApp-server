import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";
import {
  approveDepositRequest,
  rejectDepositRequest,
} from "../src/modules/wallet/wallet.deposit.service";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

const users: Record<string, TestUser> = {};
const createdUserIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `dep_${runId}_${suffix}@example.com`;
  const username = `dq${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`dep-test-${runId}-${suffix}`, `Dep ${suffix}`, email, username]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    email,
    username,
    token: signAuthToken({ sub: res.rows[0].id, email }),
  };
}

async function getBalance(user: TestUser): Promise<number> {
  const res = await request(app)
    .get("/api/wallet/me")
    .set(auth(user))
    .expect(200);
  return res.body.data.balance as number;
}

async function setPaymentMethodEnabled(
  method: "bkash" | "nagad",
  enabled: boolean,
  receiverNumber: string | null
): Promise<void> {
  await pool.query(
    `UPDATE payment_method_configs
     SET is_enabled = $2, receiver_number = $3, updated_at = NOW()
     WHERE payment_method = $1`,
    [method, enabled, receiverNumber]
  );
}

// Test-only receiver numbers; production config stays disabled/unset
// and is restored in afterAll.
const BKASH_TEST_NUMBER = "01700000001";
const NAGAD_TEST_NUMBER = "01700000002";

let bkashTrx = "";
let nagadTrx = "";
let bkashDepositId = "";
let nagadDepositId = "";

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.depositor = await createUser("depositor");
  users.other = await createUser("other");
  users.admin = await createUser("admin");
  await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [
    users.admin.id,
  ]);
  await setPaymentMethodEnabled("bkash", true, BKASH_TEST_NUMBER);
  await setPaymentMethodEnabled("nagad", true, NAGAD_TEST_NUMBER);
});

afterAll(async () => {
  await setPaymentMethodEnabled("bkash", false, null);
  await setPaymentMethodEnabled("nagad", false, null);
  for (const id of createdUserIds) {
    await pool.query("DELETE FROM users WHERE id = $1", [id]);
  }
  await closeDatabasePool();
});

describe("deposit payment methods", () => {
  it("requires authentication", async () => {
    await request(app).get("/api/wallet/deposit/payment-methods").expect(401);
  });

  it("returns enabled methods with receiver configuration", async () => {
    const res = await request(app)
      .get("/api/wallet/deposit/payment-methods")
      .set(auth(users.depositor))
      .expect(200);
    const methods = res.body.data as Array<{
      paymentMethod: string;
      label: string;
      receiverNumber: string;
      accountType: string;
      minAmount: number | null;
      maxAmount: number | null;
    }>;
    expect(methods.map((m) => m.paymentMethod)).toEqual(["bkash", "nagad"]);
    const bkash = methods.find((m) => m.paymentMethod === "bkash");
    expect(bkash?.label).toBe("bKash");
    expect(bkash?.receiverNumber).toBe(BKASH_TEST_NUMBER);
    expect(bkash?.accountType).toBe("personal");
    expect(bkash?.minAmount).toBe(10);
    expect(bkash?.maxAmount).toBe(50000);
  });

  it("excludes disabled methods", async () => {
    await setPaymentMethodEnabled("nagad", false, NAGAD_TEST_NUMBER);
    try {
      const res = await request(app)
        .get("/api/wallet/deposit/payment-methods")
        .set(auth(users.depositor))
        .expect(200);
      expect(
        (res.body.data as Array<{ paymentMethod: string }>).map(
          (m) => m.paymentMethod
        )
      ).toEqual(["bkash"]);
    } finally {
      await setPaymentMethodEnabled("nagad", true, NAGAD_TEST_NUMBER);
    }
  });
});

describe("deposit request creation", () => {
  it("requires authentication", async () => {
    await request(app)
      .post("/api/wallet/deposit/requests")
      .send({ amount: 500, paymentMethod: "bkash", transactionId: "ABC123XYZ" })
      .expect(401);
  });

  it("creates a pending bKash deposit without crediting the wallet", async () => {
    const before = await getBalance(users.depositor);
    bkashTrx = `BK${runId}A1`;
    const res = await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 500, paymentMethod: "bkash", transactionId: bkashTrx })
      .expect(201);
    expect(res.body.data.status).toBe("pending");
    expect(res.body.data.amount).toBe(500);
    expect(res.body.data.amountPoisha).toBe(50000);
    expect(res.body.data.paymentMethod).toBe("bkash");
    expect(res.body.data.transactionId).toBe(bkashTrx);
    bkashDepositId = res.body.data.id as string;
    expect(await getBalance(users.depositor)).toBe(before);
  });

  it("creates a pending Nagad deposit", async () => {
    nagadTrx = `NG${runId}B2`;
    const res = await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 250, paymentMethod: "nagad", transactionId: nagadTrx })
      .expect(201);
    expect(res.body.data.status).toBe("pending");
    expect(res.body.data.paymentMethod).toBe("nagad");
    nagadDepositId = res.body.data.id as string;
  });

  it("rejects zero and negative amounts", async () => {
    await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 0, paymentMethod: "bkash", transactionId: `Z${runId}ZERO1` })
      .expect(400);
    await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: -50, paymentMethod: "bkash", transactionId: `N${runId}NEG1` })
      .expect(400);
  });

  it("rejects amounts with more than 2 decimal places", async () => {
    await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 100.005, paymentMethod: "bkash", transactionId: `D${runId}DEC1` })
      .expect(400);
  });

  it("rejects amounts below the configured minimum", async () => {
    const res = await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 5, paymentMethod: "bkash", transactionId: `M${runId}MIN1` })
      .expect(400);
    expect(res.body.error.code).toBe("AMOUNT_BELOW_MINIMUM");
  });

  it("rejects amounts above the configured maximum", async () => {
    const res = await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 50001, paymentMethod: "bkash", transactionId: `M${runId}MAX1` })
      .expect(400);
    expect(res.body.error.code).toBe("AMOUNT_ABOVE_MAXIMUM");
  });

  it("rejects a missing transaction ID", async () => {
    await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 500, paymentMethod: "bkash" })
      .expect(400);
  });

  it("rejects a too-short transaction ID", async () => {
    await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 500, paymentMethod: "bkash", transactionId: "AB1" })
      .expect(400);
  });

  it("rejects a duplicate transaction ID", async () => {
    const res = await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 500, paymentMethod: "bkash", transactionId: bkashTrx })
      .expect(409);
    expect(res.body.error.code).toBe("DUPLICATE_TRANSACTION_ID");
  });

  it("rejects the same transaction ID under the other method", async () => {
    const res = await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({ amount: 500, paymentMethod: "nagad", transactionId: bkashTrx })
      .expect(409);
    expect(res.body.error.code).toBe("DUPLICATE_TRANSACTION_ID");
  });

  it("normalizes transaction IDs so case variants collide", async () => {
    const res = await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .send({
        amount: 500,
        paymentMethod: "bkash",
        transactionId: bkashTrx.toLowerCase(),
      })
      .expect(409);
    expect(res.body.error.code).toBe("DUPLICATE_TRANSACTION_ID");
  });

  it("rejects deposits for a disabled method", async () => {
    await setPaymentMethodEnabled("nagad", false, NAGAD_TEST_NUMBER);
    try {
      const res = await request(app)
        .post("/api/wallet/deposit/requests")
        .set(auth(users.depositor))
        .send({
          amount: 100,
          paymentMethod: "nagad",
          transactionId: `X${runId}DIS1`,
        })
        .expect(400);
      expect(res.body.error.code).toBe("PAYMENT_METHOD_UNAVAILABLE");
    } finally {
      await setPaymentMethodEnabled("nagad", true, NAGAD_TEST_NUMBER);
    }
  });
});

describe("deposit history ownership", () => {
  it("lists only the authenticated user's requests", async () => {
    const res = await request(app)
      .get("/api/wallet/deposit/requests")
      .set(auth(users.depositor))
      .expect(200);
    const ids = (res.body.data.items as Array<{ id: string }>).map((i) => i.id);
    expect(ids).toContain(bkashDepositId);
    expect(ids).toContain(nagadDepositId);
    expect(res.body.data.pagination.total).toBeGreaterThanOrEqual(2);
  });

  it("returns an empty history for a user with no deposits", async () => {
    const res = await request(app)
      .get("/api/wallet/deposit/requests")
      .set(auth(users.other))
      .expect(200);
    expect(res.body.data.items).toEqual([]);
    expect(res.body.data.pagination.total).toBe(0);
  });

  it("returns own deposit by id", async () => {
    const res = await request(app)
      .get(`/api/wallet/deposit/requests/${bkashDepositId}`)
      .set(auth(users.depositor))
      .expect(200);
    expect(res.body.data.id).toBe(bkashDepositId);
    expect(res.body.data.transactionId).toBe(bkashTrx);
  });

  it("returns 404 for another user's deposit", async () => {
    const res = await request(app)
      .get(`/api/wallet/deposit/requests/${bkashDepositId}`)
      .set(auth(users.other))
      .expect(404);
    expect(res.body.error.code).toBe("DEPOSIT_REQUEST_NOT_FOUND");
  });
});

describe("admin approval service (internal)", () => {
  it("credits the wallet exactly once on approval", async () => {
    const before = await getBalance(users.depositor);
    const approved = await approveDepositRequest(
      users.admin.id,
      bkashDepositId
    );
    expect(approved.status).toBe("approved");
    expect(approved.verifiedAt).not.toBeNull();
    expect(await getBalance(users.depositor)).toBe(before + 500);

    const ledger = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM wallet_transactions
       WHERE user_id = $1 AND category = 'deposit'
         AND reference_id = $2 AND kind = 'credit'`,
      [users.depositor.id, bkashDepositId]
    );
    expect(Number(ledger.rows[0].count)).toBe(1);

    // Second approval must fail and must not credit again.
    await expect(
      approveDepositRequest(users.admin.id, bkashDepositId)
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "DEPOSIT_REQUEST_NOT_PENDING",
    });
    expect(await getBalance(users.depositor)).toBe(before + 500);
  });

  it("records rejection reason without crediting", async () => {
    const before = await getBalance(users.depositor);
    const rejected = await rejectDepositRequest(
      users.admin.id,
      nagadDepositId,
      "Transaction not found in Nagad account"
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejectionReason).toBe(
      "Transaction not found in Nagad account"
    );
    expect(await getBalance(users.depositor)).toBe(before);

    const res = await request(app)
      .get(`/api/wallet/deposit/requests/${nagadDepositId}`)
      .set(auth(users.depositor))
      .expect(200);
    expect(res.body.data.status).toBe("rejected");
    expect(res.body.data.rejectionReason).toBe(
      "Transaction not found in Nagad account"
    );

    await expect(
      approveDepositRequest(users.admin.id, nagadDepositId)
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "DEPOSIT_REQUEST_NOT_PENDING",
    });
  });

  it("throws 404 for an unknown deposit id", async () => {
    const fakeId = "00000000-0000-4000-8000-000000000001";
    await expect(
      approveDepositRequest(users.admin.id, fakeId)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "DEPOSIT_REQUEST_NOT_FOUND",
    });
  });
});
