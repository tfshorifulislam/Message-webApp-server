import { afterAll, describe, expect, it } from "vitest";
import { closeDatabasePool, pool } from "../src/config/database";
import {
  initializeDatabaseSchema,
  REQUIRED_TABLES,
} from "../src/database/init";

describe("Database Schema Initialization", () => {
  const tempSchema = `test_db_init_${Date.now()}`;

  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${tempSchema}" CASCADE`);
    await closeDatabasePool();
  });

  it("verifies existing public schema idempotently without modifying data", async () => {
    const first = await initializeDatabaseSchema({ schema: "public" });
    expect(first.verifiedTables).toEqual([...REQUIRED_TABLES]);
    expect(first.createdTables).toEqual([]);
    expect(first.existingTables).toEqual([...REQUIRED_TABLES]);

    const second = await initializeDatabaseSchema({ schema: "public" });
    expect(second.createdTables).toEqual([]);
    expect(second.existingTables).toEqual([...REQUIRED_TABLES]);
  });

  it("creates missing tables automatically while preserving existing tables and records", async () => {
    await pool.query(`CREATE SCHEMA "${tempSchema}"`);

    // 1. Fresh empty schema: all required tables should be created
    const initial = await initializeDatabaseSchema({ schema: tempSchema });
    expect(initial.createdTables).toEqual([...REQUIRED_TABLES]);
    expect(initial.existingTables).toEqual([]);

    // 2. Insert a record into users, then drop only `calls` to simulate partial missing tables
    await pool.query(
      `INSERT INTO "${tempSchema}".users (google_id, name, email, username)
       VALUES ($1, $2, $3, $4)`,
      ["g-init-1", "Init User", "init@example.com", "inituser"]
    );
    await pool.query(`DROP TABLE "${tempSchema}".call_participants`);
    await pool.query(`DROP TABLE "${tempSchema}".calls`);

    // 3. Re-run initializer: `calls` and `call_participants` should be created; existing user must remain intact
    const recovered = await initializeDatabaseSchema({ schema: tempSchema });
    expect(recovered.createdTables).toEqual(["calls", "call_participants"]);
    expect(recovered.existingTables).toEqual(
      REQUIRED_TABLES.filter(
        (t) => t !== "calls" && t !== "call_participants"
      )
    );

    const userRes = await pool.query<{ email: string }>(
      `SELECT email FROM "${tempSchema}".users WHERE google_id = $1`,
      ["g-init-1"]
    );
    expect(userRes.rowCount).toBe(1);
    expect(userRes.rows[0].email).toBe("init@example.com");

    // 4. Run again when all tables exist: completely idempotent
    const repeat = await initializeDatabaseSchema({ schema: tempSchema });
    expect(repeat.createdTables).toEqual([]);
    expect(repeat.existingTables).toEqual([...REQUIRED_TABLES]);
  });
});
