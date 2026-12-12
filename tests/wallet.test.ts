import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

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
let firstWithdrawalId = "";
let bankWithdrawalId = "";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `wallet_${runId}_${suffix}@example.com`;
  const username = `wl${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`wallet-test-${runId}-${suffix}`, `Wallet ${suffix}`, email, username]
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

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.owner = await createUser("owner");
  users.other = await createUser("other");
  users.admin = await createUser("admin");
  await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [
    users.admin.id,
  ]);
});

afterAll(async () => {
  for (const id of createdUserIds) {
    await pool.query("DELETE FROM users WHERE id = $1", [id]);
  }
  await closeDatabasePool();
});

describe("wallet balance and credits", () => {
  it("requires authentication", async () => {
    await request(app).get("/api/wallet/me").expect(401);
  });

  it("starts a new wallet at zero balance", async () => {
    const res = await request(app)
      .get("/api/wallet/me")
      .set(auth(users.owner))
      .expect(200);
    expect(res.body.data.balance).toBe(0);
    expect(res.body.data.currency).toBe("BDT");
  });

  it("forbids non-admin credits", async () => {
    await request(app)
      .post("/api/wallet/admin/credits")
      .set(auth(users.owner))
      .send({ userId: users.owner.id, amount: 1000 })
      .expect(403);
  });

  it("credits balance via admin disbursement", async () => {
    const res = await request(app)
      .post("/api/wallet/admin/credits")
      .set(auth(users.admin))
      .send({ userId: users.owner.id, amount: 1000, note: "Test payout" })
      .expect(200);
    expect(res.body.data.balance).toBe(1000);
    expect(await getBalance(users.owner)).toBe(1000);
  });
});

describe("withdrawals", () => {
  it("rejects amounts below the ৳500 minimum", async () => {
    await request(app)
      .post("/api/wallet/withdrawals")
      .set(auth(users.owner))
      .send({ method: "bkash", amount: 499, accountNumber: "01712345678" })
      .expect(400);
    expect(await getBalance(users.owner)).toBe(1000);
  });

  it("rejects invalid mobile account numbers", async () => {
    await request(app)
      .post("/api/wallet/withdrawals")
      .set(auth(users.owner))
      .send({ method: "bkash", amount: 500, accountNumber: "12345" })
      .expect(400);
    expect(await getBalance(users.owner)).toBe(1000);
  });

  it("rejects amounts exceeding the available balance", async () => {
    await request(app)
      .post("/api/wallet/withdrawals")
      .set(auth(users.owner))
      .send({ method: "nagad", amount: 1500, accountNumber: "01712345678" })
      .expect(400);
    expect(await getBalance(users.owner)).toBe(1000);
  });

  it("deducts immediately and records a pending debit", async () => {
    const res = await request(app)
      .post("/api/wallet/withdrawals")
      .set(auth(users.owner))
      .send({ method: "bkash", amount: 500, accountNumber: "01712345678" })
      .expect(201);
    firstWithdrawalId = res.body.data.withdrawal.id;
    expect(res.body.data.withdrawal.status).toBe("pending");
    expect(res.body.data.withdrawal.accountMasked).toBe("****5678");
    expect(res.body.data.balance).toBe(500);
    expect(await getBalance(users.owner)).toBe(500);
  });

  it("cannot double-spend the deducted balance", async () => {
    await request(app)
      .post("/api/wallet/withdrawals")
      .set(auth(users.owner))
      .send({ method: "bkash", amount: 600, accountNumber: "01712345678" })
      .expect(400);
    expect(await getBalance(users.owner)).toBe(500);
  });

  it("non-admin cannot review withdrawals", async () => {
    await request(app)
      .patch(`/api/wallet/withdrawals/${firstWithdrawalId}`)
      .set(auth(users.owner))
      .send({ status: "approved" })
      .expect(403);
  });

  it("admin rejection refunds the amount", async () => {
    const res = await request(app)
      .patch(`/api/wallet/withdrawals/${firstWithdrawalId}`)
      .set(auth(users.admin))
      .send({ status: "rejected" })
      .expect(200);
    expect(res.body.data.status).toBe("rejected");
    expect(await getBalance(users.owner)).toBe(1000);

    const txns = await request(app)
      .get("/api/wallet/transactions?limit=50")
      .set(auth(users.owner))
      .expect(200);
    const refund = txns.body.data.items.find(
      (entry: { category: string }) => entry.category === "refund"
    );
    expect(refund).toBeDefined();
    expect(refund.kind).toBe("credit");
    expect(refund.amount).toBe(500);
    const debit = txns.body.data.items.find(
      (entry: { category: string }) => entry.category === "withdrawal"
    );
    expect(debit.status).toBe("rejected");
  });

  it("admin approval completes a bank withdrawal", async () => {
    const created = await request(app)
      .post("/api/wallet/withdrawals")
      .set(auth(users.owner))
      .send({ method: "bank", amount: 500, accountNumber: "12345678901" })
      .expect(201);
    bankWithdrawalId = created.body.data.withdrawal.id;
    expect(await getBalance(users.owner)).toBe(500);

    await request(app)
      .patch(`/api/wallet/withdrawals/${bankWithdrawalId}`)
      .set(auth(users.admin))
      .send({ status: "approved" })
      .expect(200);
    expect(await getBalance(users.owner)).toBe(500);

    const txns = await request(app)
      .get("/api/wallet/transactions?limit=50")
      .set(auth(users.owner))
      .expect(200);
    const debit = txns.body.data.items.find(
      (entry: { id: string }) =>
        entry.id === created.body.data.withdrawal.id ||
        (entry.category === "withdrawal" && entry.method === "bank")
    );
    expect(debit.status).toBe("completed");
  });

  it("rejects reviewing an already-reviewed withdrawal", async () => {
    await request(app)
      .patch(`/api/wallet/withdrawals/${bankWithdrawalId}`)
      .set(auth(users.admin))
      .send({ status: "rejected" })
      .expect(409);
  });
});

describe("transaction history", () => {
  it("returns newest first with pagination", async () => {
    const page1 = await request(app)
      .get("/api/wallet/transactions?page=1&limit=2")
      .set(auth(users.owner))
      .expect(200);
    expect(page1.body.data.items).toHaveLength(2);
    expect(page1.body.data.pagination.total).toBeGreaterThanOrEqual(4);
    const [first, second] = page1.body.data.items;
    expect(
      new Date(first.createdAt).getTime()
    ).toBeGreaterThanOrEqual(new Date(second.createdAt).getTime());

    const page2 = await request(app)
      .get("/api/wallet/transactions?page=2&limit=2")
      .set(auth(users.owner))
      .expect(200);
    const page1Ids = new Set(
      page1.body.data.items.map((entry: { id: string }) => entry.id)
    );
    expect(
      page2.body.data.items.some((entry: { id: string }) =>
        page1Ids.has(entry.id)
      )
    ).toBe(false);
  });

  it("isolates transactions per user", async () => {
    const res = await request(app)
      .get("/api/wallet/transactions")
      .set(auth(users.other))
      .expect(200);
    expect(res.body.data.items).toHaveLength(0);
    expect(res.body.data.pagination.total).toBe(0);
  });
});
