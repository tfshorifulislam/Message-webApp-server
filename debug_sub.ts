import { createApp } from "./src/app";
import { pool } from "./src/config/database";
import { initializeDatabaseSchema } from "./src/database/init";
import { signAuthToken } from "./src/utils/jwt";
import request from "supertest";

const app = createApp();
(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1,$2,$3,$4,TRUE) RETURNING id`,
    ["dbg-test-1", "Debug User", "dbg1@example.com", "dbg1"]
  );
  const id = res.rows[0].id;
  await pool.query(
    `INSERT INTO wallets (user_id, balance_poisha) VALUES ($1, 15000) ON CONFLICT (user_id) DO UPDATE SET balance_poisha = 15000`,
    [id]
  );
  const token = signAuthToken({ sub: id, email: "dbg1@example.com" });
  const r = await request(app)
    .post("/api/subscription/purchase")
    .set("Authorization", `Bearer ${token}`);
  console.log("STATUS", r.status);
  console.log("BODY", JSON.stringify(r.body, null, 2));
  await pool.query("DELETE FROM users WHERE id = $1", [id]);
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
