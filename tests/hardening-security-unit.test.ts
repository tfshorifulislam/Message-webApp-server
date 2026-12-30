import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn();
const mockWithTransaction = vi.fn();
const mockSocketToEmit = vi.fn();
const mockSocketTo = vi.fn(() => ({ emit: mockSocketToEmit }));
const mockSocketGlobalEmit = vi.fn();

vi.mock("../src/config/database", () => ({
  pool: { query: (...args: unknown[]) => mockQuery(...args) },
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: (...args: unknown[]) => mockWithTransaction(...args),
  closeDatabasePool: vi.fn(),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => ({
    to: mockSocketTo,
    emit: mockSocketGlobalEmit,
  }),
}));

import {
  getPreKeyBundlesForUser,
} from "../src/modules/e2ee/e2ee.service";
import {
  isValidB2MediaUrl,
  resetB2Client,
} from "../src/services/b2";
import { createVideoStatusSchema } from "../src/modules/statuses/statuses.validation";
import { createDepositRequest } from "../src/modules/wallet/wallet.deposit.service";
import { createVerificationPaymentRequest } from "../src/modules/subscription/verification-payment.service";
import { getOrderedMigrationFiles } from "../src/database/migrate";
import {
  REQUIRED_CRITICAL_COLUMNS,
  REQUIRED_CRITICAL_INDEXES,
  REQUIRED_TABLES,
  verifyDatabaseSchema,
} from "../src/database/init";
import fs from "fs";
import os from "os";
import path from "path";

const ORIGINAL_ENV = { ...process.env };

describe("Hardening: E2EE Peer Authorization & OTK Protection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthorized peer without consuming one-time prekeys", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          is_blocked: false,
          has_shared_conversation: false,
          is_mutual: false,
        },
      ],
    });

    await expect(
      getPreKeyBundlesForUser("target-user", undefined, true, "attacker-user")
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "E2EE_PEER_NOT_AUTHORIZED",
    });

    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it("rejects blocked peer even if a shared conversation exists", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          is_blocked: true,
          has_shared_conversation: true,
          is_mutual: true,
        },
      ],
    });

    await expect(
      getPreKeyBundlesForUser("target-user", undefined, true, "blocked-user")
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "E2EE_PEER_NOT_AUTHORIZED",
    });

    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it("allows authorized peer, consumes one OTK, and handles OTK exhaustion", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          is_blocked: false,
          has_shared_conversation: true,
          is_mutual: false,
        },
      ],
    });

    const txClient = {
      query: vi
        .fn()
        // user_devices
        .mockResolvedValueOnce({
          rows: [
            {
              user_id: "target-user",
              device_id: 1,
              registration_id: 42,
              identity_key: "IDKEY",
              signed_prekey_id: 7,
              signed_prekey_public: "SPK",
              signed_prekey_signature: "SIG",
            },
          ],
        })
        // device_one_time_prekeys (exhausted -> empty)
        .mockResolvedValueOnce({ rows: [] }),
    };

    mockWithTransaction.mockImplementationOnce(
      async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)
    );

    const bundles = await getPreKeyBundlesForUser(
      "target-user",
      undefined,
      true,
      "peer-user"
    );
    expect(bundles).toHaveLength(1);
    expect(bundles[0].oneTimePreKey).toBeNull();
  });
});

describe("Hardening: Strict Canonical B2 URL Validation", () => {
  beforeEach(() => {
    resetB2Client();
    process.env.B2_KEY_ID = "key";
    process.env.B2_APPLICATION_KEY = "app";
    process.env.B2_BUCKET_NAME = "qmeet-media";
    process.env.B2_ENDPOINT = "s3.us-west-004.backblazeb2.com";
    process.env.B2_REGION = "us-west-004";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("accepts canonical B2 URL for configured bucket and rejects malicious/malformed URLs", () => {
    expect(
      isValidB2MediaUrl(
        "https://s3.us-west-004.backblazeb2.com/qmeet-media/qmeet/statuses/u1/v.mp4",
        "qmeet/statuses/u1/v.mp4"
      )
    ).toBe(true);

    // Substring attack
    expect(
      isValidB2MediaUrl("https://evil.com/backblazeb2.com/qmeet-media/v.mp4")
    ).toBe(false);
    // Lookalike subdomain attack
    expect(
      isValidB2MediaUrl(
        "https://s3.us-west-004.backblazeb2.com.attacker.com/qmeet-media/v.mp4"
      )
    ).toBe(false);
    // Non-HTTPS
    expect(
      isValidB2MediaUrl(
        "http://s3.us-west-004.backblazeb2.com/qmeet-media/v.mp4"
      )
    ).toBe(false);
    // Path traversal
    expect(
      isValidB2MediaUrl(
        "https://s3.us-west-004.backblazeb2.com/qmeet-media/qmeet/../secret"
      )
    ).toBe(false);
    // Wrong bucket
    expect(
      isValidB2MediaUrl(
        "https://s3.us-west-004.backblazeb2.com/other-bucket/v.mp4"
      )
    ).toBe(false);
    // Key mismatch
    expect(
      isValidB2MediaUrl(
        "https://s3.us-west-004.backblazeb2.com/qmeet-media/qmeet/statuses/u1/other.mp4",
        "qmeet/statuses/u1/v.mp4"
      )
    ).toBe(false);

    const parsed = createVideoStatusSchema.safeParse({
      uploadToken: "token-1234567890",
      publicId: "qmeet/statuses/u1/v.mp4",
      secureUrl: "https://evil.com/backblazeb2.com/video.mp4",
      bytes: 1024,
      durationSeconds: 10,
      width: 720,
      height: 1280,
      mimeType: "video/mp4",
      caption: "Hello",
    });
    expect(parsed.success).toBe(false);
  });
});

describe("Hardening: Cross-Type Payment Transaction ID Uniqueness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects duplicate transaction_id submitted to wallet deposit after verification payment", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          payment_method: "bkash",
          receiver_number: "01700000000",
          account_type: "personal",
          instructions: null,
          min_amount_poisha: 1000,
          max_amount_poisha: 5000000,
          is_enabled: true,
        },
      ],
    });

    const uniqueViolation = Object.assign(new Error("duplicate key"), {
      code: "23505",
    });
    const txClient = {
      query: vi.fn().mockRejectedValueOnce(uniqueViolation),
    };
    mockWithTransaction.mockImplementationOnce(
      async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)
    );

    await expect(
      createDepositRequest("user-1", {
        amount: 150,
        paymentMethod: "bkash",
        transactionId: "TXN999",
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "DUPLICATE_TRANSACTION_ID",
    });
  });

  it("rejects duplicate transaction_id submitted to verification payment after wallet deposit", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ is_enabled: true, receiver_number: "01700000000" }],
    });

    const uniqueViolation = Object.assign(new Error("duplicate key"), {
      code: "23505",
    });
    const txClient = {
      query: vi.fn().mockRejectedValueOnce(uniqueViolation),
    };
    mockWithTransaction.mockImplementationOnce(
      async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)
    );

    await expect(
      createVerificationPaymentRequest("user-1", {
        paymentMethod: "bkash",
        transactionId: "TXN999",
      })
    ).rejects.toMatchObject({
      statusCode: 409,
      code: "DUPLICATE_TRANSACTION_ID",
    });
  });
});

describe("Hardening: Migration Ordering & Read-Only Startup Schema Verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("orders migrations numerically and rejects new duplicate prefixes", () => {
    const ordered = getOrderedMigrationFiles(
      path.join(process.cwd(), "database", "migrations")
    );
    expect(ordered[0]).toBe("001_initial_schema.sql");
    expect(ordered[ordered.length - 1]).toBe(
      "060_drop_unused_follow_quota_week_start_index.sql"
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qmeet-mig-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "042_first.sql"), "SELECT 1;");
      fs.writeFileSync(path.join(tmpDir, "042_second.sql"), "SELECT 1;");
      expect(() => getOrderedMigrationFiles(tmpDir)).toThrow(
        /Duplicate migration prefix 42/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifyDatabaseSchema checks required tables, columns, indexes, and migrations without running DDL", async () => {
    const allMigrations = getOrderedMigrationFiles(
      path.join(process.cwd(), "database", "migrations")
    );

    mockQuery
      .mockResolvedValueOnce({
        rows: REQUIRED_TABLES.map((tablename) => ({ tablename })),
      })
      .mockResolvedValueOnce({
        rows: REQUIRED_CRITICAL_COLUMNS.map((c) => ({
          table_name: c.table,
          column_name: c.column,
        })),
      })
      .mockResolvedValueOnce({
        rows: REQUIRED_CRITICAL_INDEXES.map((indexname) => ({ indexname })),
      })
      .mockResolvedValueOnce({
        rows: allMigrations.map((version) => ({ version })),
      });

    const ok = await verifyDatabaseSchema({ schema: "public" });
    expect(ok.verifiedTables).toEqual([...REQUIRED_TABLES]);
    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(String(mockQuery.mock.calls[0][0])).toContain("FROM pg_tables");

    // Missing table
    mockQuery.mockResolvedValueOnce({
      rows: [{ tablename: "users" }],
    });
    await expect(
      verifyDatabaseSchema({ schema: "public" })
    ).rejects.toThrow("Database schema verification failed: missing tables");

    // Unapplied migration
    mockQuery
      .mockResolvedValueOnce({
        rows: REQUIRED_TABLES.map((tablename) => ({ tablename })),
      })
      .mockResolvedValueOnce({
        rows: REQUIRED_CRITICAL_COLUMNS.map((c) => ({
          table_name: c.table,
          column_name: c.column,
        })),
      })
      .mockResolvedValueOnce({
        rows: REQUIRED_CRITICAL_INDEXES.map((indexname) => ({ indexname })),
      })
      .mockResolvedValueOnce({
        rows: [],
      });
    await expect(
      verifyDatabaseSchema({ schema: "public" })
    ).rejects.toThrow(
      "Database schema verification failed: unapplied migrations"
    );
  });
});
