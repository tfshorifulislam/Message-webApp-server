import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import {
  approveVerificationPayment,
  rejectVerificationPayment,
} from "../src/modules/subscription/verification-payment.service";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();
const DAY_MS = 86_400_000;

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
  const email = `vrf_${runId}_${suffix}@example.com`;
  const username = `vq${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`vrf-test-${runId}-${suffix}`, `Vrf ${suffix}`, email, username]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    email,
    username,
    token: signAuthToken({ sub: res.rows[0].id, email }),
  };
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

let trxCounter = 0;
function nextTrxId(): string {
  trxCounter += 1;
  return `VTX${runId}C${trxCounter}`;
}

async function getSubscription(user: TestUser) {
  return request(app).get("/api/subscription/me").set(auth(user)).expect(200);
}

async function getVerifiedUntil(userId: string): Promise<Date> {
  const res = await pool.query<{ verified_until: Date }>(
    "SELECT verified_until FROM users WHERE id = $1",
    [userId]
  );
  return res.rows[0].verified_until;
}

function createPayment(
  user: TestUser,
  opts: { paymentMethod?: string; transactionId?: string; amount?: number } = {}
) {
  const body: Record<string, unknown> = {
    paymentMethod: opts.paymentMethod ?? "bkash",
    transactionId: opts.transactionId ?? nextTrxId(),
  };
  if (opts.amount !== undefined) body.amount = opts.amount;
  return request(app)
    .post("/api/subscription/verification-payments/requests")
    .set(auth(user))
    .send(body);
}

const BKASH_TEST_NUMBER = "01700000003";
const NAGAD_TEST_NUMBER = "01700000004";

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.buyer = await createUser("buyer");
  users.other = await createUser("other");
  users.rejectee = await createUser("rejectee");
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

describe("verification payment requests", () => {
  it("requires authentication", async () => {
    await request(app)
      .get("/api/subscription/verification-payments/methods")
      .expect(401);
    await request(app)
      .post("/api/subscription/verification-payments/requests")
      .send({ paymentMethod: "bkash", transactionId: nextTrxId() })
      .expect(401);
    await request(app)
      .get("/api/subscription/verification-payments/requests")
      .expect(401);
  });

  it("returns enabled bKash/Nagad methods with receiver numbers", async () => {
    const res = await request(app)
      .get("/api/subscription/verification-payments/methods")
      .set(auth(users.buyer))
      .expect(200);
    const methods = res.body.data as Array<{
      paymentMethod: string;
      receiverNumber: string;
    }>;
    expect(methods.map((m) => m.paymentMethod).sort()).toEqual([
      "bkash",
      "nagad",
    ]);
    expect(
      methods.find((m) => m.paymentMethod === "bkash")?.receiverNumber
    ).toBe(BKASH_TEST_NUMBER);
  });

  it("creates a pending request WITHOUT activating verification", async () => {
    const res = await createPayment(users.buyer).expect(201);
    expect(res.body.data.status).toBe("pending");
    expect(res.body.data.amount).toBe(150);
    expect(res.body.data.amountPoisha).toBe(15000);
    expect(res.body.data.paymentMethod).toBe("bkash");

    const status = await getSubscription(users.buyer);
    expect(status.body.data.isActive).toBe(false);

    const insights = await request(app)
      .get("/api/dashboard/insights")
      .set(auth(users.buyer))
      .expect(200);
    expect(insights.body.data.verified).toBe(false);

    const me = await request(app)
      .get("/api/users/me")
      .set(auth(users.buyer))
      .expect(200);
    expect(me.body.data.isVerified).toBe(false);
  });

  it("rejects a wrong client-sent amount and accepts exactly ৳150", async () => {
    const bad = await createPayment(users.buyer, { amount: 100 }).expect(400);
    expect(bad.body.error.code).toBe("INVALID_VERIFICATION_AMOUNT");

    const good = await createPayment(users.buyer, {
      paymentMethod: "nagad",
      amount: 150,
    }).expect(201);
    expect(good.body.data.amountPoisha).toBe(15000);
  });

  it("rejects invalid transaction IDs and methods", async () => {
    await createPayment(users.buyer, { transactionId: "AB1" }).expect(400);
    await createPayment(users.buyer, { paymentMethod: "card" }).expect(400);
  });

  it("prevents duplicate transaction IDs (same user, normalized, cross-user)", async () => {
    const trx = nextTrxId();
    await createPayment(users.buyer, { transactionId: trx }).expect(201);

    const same = await createPayment(users.buyer, { transactionId: trx }).expect(409);
    expect(same.body.error.code).toBe("DUPLICATE_TRANSACTION_ID");

    const lowered = await createPayment(users.buyer, {
      transactionId: ` ${trx.toLowerCase()} `,
    }).expect(409);
    expect(lowered.body.error.code).toBe("DUPLICATE_TRANSACTION_ID");

    const crossUser = await createPayment(users.other, {
      transactionId: trx,
    }).expect(409);
    expect(crossUser.body.error.code).toBe("DUPLICATE_TRANSACTION_ID");
  });

  it("rejects a transaction ID already used for a wallet deposit", async () => {
    const trx = nextTrxId();
    await request(app)
      .post("/api/wallet/deposit/requests")
      .set(auth(users.buyer))
      .send({
        amount: 150,
        paymentMethod: "bkash",
        transactionId: trx,
      })
      .expect(201);
    const res = await createPayment(users.buyer, { transactionId: trx }).expect(409);
    expect(res.body.error.code).toBe("DUPLICATE_TRANSACTION_ID");
  });

  it("rejects a disabled payment method", async () => {
    await setPaymentMethodEnabled("nagad", false, null);
    try {
      const res = await createPayment(users.buyer, {
        paymentMethod: "nagad",
      }).expect(400);
      expect(res.body.error.code).toBe("PAYMENT_METHOD_UNAVAILABLE");
    } finally {
      await setPaymentMethodEnabled("nagad", true, NAGAD_TEST_NUMBER);
    }
  });

  it("lists only own requests with pagination shape", async () => {
    const res = await request(app)
      .get("/api/subscription/verification-payments/requests?page=1&limit=10")
      .set(auth(users.buyer))
      .expect(200);
    expect(Array.isArray(res.body.data.items)).toBe(true);
    expect(res.body.data.pagination.total).toBeGreaterThanOrEqual(3);
    expect(
      res.body.data.items.every(
        (item: { status: string }) =>
          ["pending", "approved", "rejected"].includes(item.status)
      )
    ).toBe(true);

    const otherList = await request(app)
      .get("/api/subscription/verification-payments/requests")
      .set(auth(users.other))
      .expect(200);
    expect(otherList.body.data.pagination.total).toBe(0);
  });

  it("hides other users' requests (404 on detail)", async () => {
    const created = await createPayment(users.buyer).expect(201);
    await request(app)
      .get(
        `/api/subscription/verification-payments/requests/${created.body.data.id}`
      )
      .set(auth(users.other))
      .expect(404);

    const own = await request(app)
      .get(
        `/api/subscription/verification-payments/requests/${created.body.data.id}`
      )
      .set(auth(users.buyer))
      .expect(200);
    expect(own.body.data.id).toBe(created.body.data.id);
  });
});

describe("verification activation on confirmed payment", () => {
  let firstRequestId = "";
  let firstExpiryMs = 0;

  it("activates verification for 30 days only after approval", async () => {
    const created = await createPayment(users.buyer).expect(201);
    firstRequestId = created.body.data.id;

    const approved = await approveVerificationPayment(
      users.admin.id,
      firstRequestId
    );
    expect(approved.status).toBe("approved");
    expect(approved.verifiedAt).not.toBeNull();

    firstExpiryMs = (await getVerifiedUntil(users.buyer.id)).getTime();
    const now = Date.now();
    expect(firstExpiryMs).toBeGreaterThan(now + 29 * DAY_MS);
    expect(firstExpiryMs).toBeLessThan(now + 31 * DAY_MS);

    const status = await getSubscription(users.buyer);
    expect(status.body.data.isActive).toBe(true);
    expect(status.body.data.status).toBe("active");
    expect(new Date(status.body.data.verifiedUntil).getTime()).toBe(
      firstExpiryMs
    );

    const csRes = await pool.query<{ expires_at: Date }>(
      "SELECT expires_at FROM creator_subscriptions WHERE user_id = $1",
      [users.buyer.id]
    );
    expect(Math.abs(csRes.rows[0].expires_at.getTime() - firstExpiryMs)).toBeLessThan(1000);

    const insights = await request(app)
      .get("/api/dashboard/insights")
      .set(auth(users.buyer))
      .expect(200);
    expect(insights.body.data.verified).toBe(true);

    const me = await request(app)
      .get("/api/users/me")
      .set(auth(users.buyer))
      .expect(200);
    expect(me.body.data.isVerified).toBe(true);

    const eligibility = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(users.buyer))
      .expect(200);
    const criterion = eligibility.body.data.criteria.find(
      (c: { key: string }) => c.key === "verified"
    );
    expect(criterion.met).toBe(true);
  });

  it("cannot activate twice from the same transaction", async () => {
    await expect(
      approveVerificationPayment(users.admin.id, firstRequestId)
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "VERIFICATION_PAYMENT_NOT_PENDING",
    });
    const after = (await getVerifiedUntil(users.buyer.id)).getTime();
    expect(after).toBe(firstExpiryMs);
  });

  it("early renewal extends the existing expiry by 30 days", async () => {
    const created = await createPayment(users.buyer).expect(201);
    await approveVerificationPayment(users.admin.id, created.body.data.id);

    const secondExpiry = (await getVerifiedUntil(users.buyer.id)).getTime();
    const diffDays = (secondExpiry - firstExpiryMs) / DAY_MS;
    expect(diffDays).toBeGreaterThan(29);
    expect(diffDays).toBeLessThan(31);
    firstExpiryMs = secondExpiry;
  });

  it("expired verification loses the badge everywhere", async () => {
    await pool.query(
      `UPDATE users SET verified_until = NOW() - INTERVAL '1 day' WHERE id = $1`,
      [users.buyer.id]
    );
    await pool.query(
      `UPDATE creator_subscriptions SET expires_at = NOW() - INTERVAL '1 day' WHERE user_id = $1`,
      [users.buyer.id]
    );

    const status = await getSubscription(users.buyer);
    expect(status.body.data.isActive).toBe(false);
    expect(status.body.data.status).toBe("expired");
    expect(status.body.data.daysRemaining).toBe(0);

    const insights = await request(app)
      .get("/api/dashboard/insights")
      .set(auth(users.buyer))
      .expect(200);
    expect(insights.body.data.verified).toBe(false);

    const me = await request(app)
      .get("/api/users/me")
      .set(auth(users.buyer))
      .expect(200);
    expect(me.body.data.isVerified).toBe(false);

    const eligibility = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(users.buyer))
      .expect(200);
    const criterion = eligibility.body.data.criteria.find(
      (c: { key: string }) => c.key === "verified"
    );
    expect(criterion.met).toBe(false);
  });

  it("repurchase after expiry starts a fresh 30-day period", async () => {
    const created = await createPayment(users.buyer).expect(201);
    const beforeApprove = Date.now();
    await approveVerificationPayment(users.admin.id, created.body.data.id);

    const expiry = (await getVerifiedUntil(users.buyer.id)).getTime();
    expect(expiry).toBeGreaterThan(beforeApprove + 29 * DAY_MS);
    expect(expiry).toBeLessThan(Date.now() + 31 * DAY_MS);

    const status = await getSubscription(users.buyer);
    expect(status.body.data.isActive).toBe(true);
  });
});

describe("verification payment rejection", () => {
  it("rejects with a reason and never activates; approval after reject fails", async () => {
    const created = await createPayment(users.rejectee).expect(201);
    const requestId = created.body.data.id;

    await expect(
      rejectVerificationPayment(users.admin.id, requestId, "  ")
    ).rejects.toMatchObject({ statusCode: 400 });

    const rejected = await rejectVerificationPayment(
      users.admin.id,
      requestId,
      "Transaction not found on bKash"
    );
    expect(rejected.status).toBe("rejected");
    expect(rejected.rejectionReason).toBe("Transaction not found on bKash");

    const status = await getSubscription(users.rejectee);
    expect(status.body.data.isActive).toBe(false);

    await expect(
      approveVerificationPayment(users.admin.id, requestId)
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "VERIFICATION_PAYMENT_NOT_PENDING",
    });
    const afterReject = await getSubscription(users.rejectee);
    expect(afterReject.body.data.isActive).toBe(false);
  });

  it("wallet purchase still works and syncs verified_until", async () => {
    await pool.query(
      `INSERT INTO wallets (user_id, balance_poisha) VALUES ($1, 15000)
       ON CONFLICT (user_id) DO UPDATE SET balance_poisha = 15000`,
      [users.rejectee.id]
    );
    const res = await request(app)
      .post("/api/subscription/purchase")
      .set(auth(users.rejectee))
      .expect(200);
    expect(res.body.data.status).toBe("active");

    const verifiedUntil = await getVerifiedUntil(users.rejectee.id);
    expect(Math.abs(verifiedUntil.getTime() - new Date(res.body.data.verifiedUntil).getTime())).toBeLessThan(1000);

    const me = await request(app)
      .get("/api/users/me")
      .set(auth(users.rejectee))
      .expect(200);
    expect(me.body.data.isVerified).toBe(true);
  });
});
