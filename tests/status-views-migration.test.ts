import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { getOrderedMigrationFiles } from "../src/database/migrate";

const MIGRATIONS_DIR = path.join(process.cwd(), "database", "migrations");

function readMigration(name: string): string {
  return fs.readFileSync(path.join(MIGRATIONS_DIR, name), "utf8");
}

describe("status_views view-count migration (050)", () => {
  it("is present and ordered before the final migration (051)", () => {
    const ordered = getOrderedMigrationFiles(MIGRATIONS_DIR);
    expect(ordered).toContain("050_status_views.sql");
    expect(ordered).toContain("051_remove_activity_tracking_tables.sql");
    expect(ordered[ordered.length - 1]).toBe(
      "051_remove_activity_tracking_tables.sql"
    );
    expect(ordered.indexOf("050_status_views.sql")).toBeLessThan(
      ordered.indexOf("051_remove_activity_tracking_tables.sql")
    );
    // 038 stays as a legacy duplicate; both 038 files run in filename order.
    expect(
      ordered.filter((f) => f.startsWith("038_"))
    ).toEqual([
      "038_post_edit_daily_quota.sql",
      "038_status_view_count.sql",
    ]);
    const idx038View = ordered.indexOf("038_status_view_count.sql");
    const idx050 = ordered.indexOf("050_status_views.sql");
    expect(idx050).toBeGreaterThan(idx038View);
  });

  it("creates status_views with the unique (status_id, user_id) key the view code relies on", () => {
    const sql = readMigration("050_status_views.sql");
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS status_views/i);
    expect(sql).toMatch(
      /PRIMARY KEY \(status_id, user_id\)/i
    );
    // The view service uses ON CONFLICT (status_id, user_id) DO NOTHING,
    // which requires exactly this unique constraint.
    const service = fs.readFileSync(
      path.join(process.cwd(), "src/modules/statuses/statuses.service.ts"),
      "utf8"
    );
    expect(service).toMatch(
      /INSERT INTO status_views \(status_id, user_id\).*ON CONFLICT \(status_id, user_id\) DO NOTHING/s
    );
  });

  it("creates the mirrored historical index on (user_id, status_id)", () => {
    const sql = readMigration("050_status_views.sql");
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS idx_status_views_user_status_unique\s+ON status_views \(user_id, status_id\)/i
    );
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_status_views_user_id/i);
  });

  it("ensures user_statuses.view_count exists and backfills non-owner counts for zero rows", () => {
    const sql = readMigration("050_status_views.sql");
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0/i);
    expect(sql).toMatch(/CHECK \(view_count >= 0\)/i);
    expect(sql).toMatch(
      /UPDATE user_statuses s\s+SET view_count = COALESCE\(v\.cnt, 0\)\s+FROM \(/i
    );
    expect(sql).toMatch(/WHERE sv\.user_id <> us\.user_id/i);
    // Only zero rows are rewritten so live counters are never reset.
    expect(sql).toMatch(/AND s\.view_count = 0/i);
  });

  it("makes the legacy 038 view-count migration self-contained (fresh-DB safe)", () => {
    const sql = readMigration("038_status_view_count.sql");
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS status_views/i);
    expect(sql).toMatch(/PRIMARY KEY \(status_id, user_id\)/i);
    expect(sql).toMatch(/ADD COLUMN IF NOT EXISTS view_count/i);
    expect(sql).toMatch(/idx_status_views_user_status_unique/i);
    expect(sql).toMatch(/AND s\.view_count\s*=\s*0/i);
  });

  it("keeps schema.sql in sync with status_views and view_count", () => {
    const schema = fs.readFileSync(
      path.join(process.cwd(), "database", "schema.sql"),
      "utf8"
    );
    expect(schema).toMatch(/CREATE TABLE IF NOT EXISTS status_views/i);
    expect(schema).toMatch(
      /status_id UUID NOT NULL REFERENCES user_statuses\(id\) ON DELETE CASCADE[\s\S]*?PRIMARY KEY \(status_id, user_id\)/
    );
    expect(schema).toMatch(/view_count INTEGER NOT NULL DEFAULT 0 CHECK \(view_count >= 0\)/);
  });

  it("includes status_views in the REQUIRED_TABLES bootstrap list", async () => {
    const { REQUIRED_TABLES } = await import("../src/database/init");
    expect(REQUIRED_TABLES).toContain("status_views");
  });
});
