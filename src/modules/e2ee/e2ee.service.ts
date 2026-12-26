import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { AppError } from "../../utils/app-error";
import { getPresenceAudienceUserIds } from "../conversations/conversations.service";
import type {
  DevicePreKeyBundle,
  DeviceSummary,
  PreKeyPublicInput,
  RegisterDeviceInput,
  SignedPreKeyPublicInput,
} from "./e2ee.types";

export async function registerDevice(
  userId: string,
  input: RegisterDeviceInput
): Promise<DeviceSummary> {
  const device = await withTransaction(async (client) => {
    const existing = await client.query<{ is_revoked: boolean; is_primary: boolean }>(
      `SELECT is_revoked, is_primary FROM user_devices WHERE user_id = $1 AND device_id = $2`,
      [userId, input.deviceId]
    );
    if (existing.rows[0]?.is_revoked) {
      throw new AppError(
        "This device ID has been revoked. Generate a new device identity.",
        403,
        "DEVICE_REVOKED"
      );
    }

    // Only the first active device on an account becomes primary automatically.
    // Subsequent devices stay secondary unless explicitly promoted.
    const activePrimary = await client.query<{ device_id: number }>(
      `SELECT device_id
       FROM user_devices
       WHERE user_id = $1 AND is_primary = TRUE AND is_revoked = FALSE
       FOR UPDATE`,
      [userId]
    );
    const shouldBePrimary =
      activePrimary.rowCount === 0 ||
      activePrimary.rows[0]?.device_id === input.deviceId;

    const upsert = await client.query<{
      id: string;
      user_id: string;
      device_id: number;
      device_name: string;
      registration_id: number;
      identity_key: string;
      signed_prekey_id: number;
      is_primary: boolean;
      is_revoked: boolean;
      revoked_at: Date | null;
      created_at: Date;
      last_seen_at: Date;
    }>(
      `INSERT INTO user_devices (
         user_id, device_id, device_name, registration_id, identity_key,
         signed_prekey_id, signed_prekey_public, signed_prekey_signature,
         is_primary, last_seen_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       ON CONFLICT (user_id, device_id) DO UPDATE SET
         device_name = EXCLUDED.device_name,
         registration_id = EXCLUDED.registration_id,
         identity_key = EXCLUDED.identity_key,
         signed_prekey_id = EXCLUDED.signed_prekey_id,
         signed_prekey_public = EXCLUDED.signed_prekey_public,
         signed_prekey_signature = EXCLUDED.signed_prekey_signature,
         is_primary = CASE
           WHEN user_devices.is_primary THEN TRUE
           ELSE EXCLUDED.is_primary
         END,
         last_seen_at = NOW()
       RETURNING id, user_id, device_id, device_name, registration_id, identity_key,
                 signed_prekey_id, is_primary, is_revoked, revoked_at, created_at, last_seen_at`,
      [
        userId,
        input.deviceId,
        input.deviceName || "Web Browser",
        input.registrationId,
        input.identityKey,
        input.signedPreKey.keyId,
        input.signedPreKey.publicKey,
        input.signedPreKey.signature,
        shouldBePrimary,
      ]
    );

    for (const pk of input.oneTimePreKeys) {
      await client.query(
        `INSERT INTO device_one_time_prekeys (user_id, device_id, key_id, public_key)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, device_id, key_id) DO NOTHING`,
        [userId, input.deviceId, pk.keyId, pk.publicKey]
      );
    }

    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM device_one_time_prekeys
       WHERE user_id = $1 AND device_id = $2 AND consumed_at IS NULL`,
      [userId, input.deviceId]
    );

    const row = upsert.rows[0];
    return {
      id: row.id,
      userId: row.user_id,
      deviceId: row.device_id,
      deviceName: row.device_name,
      registrationId: row.registration_id,
      identityKey: row.identity_key,
      signedPreKeyId: row.signed_prekey_id,
      availablePreKeys: Number(countRes.rows[0]?.count || 0),
      isPrimary: row.is_primary,
      isRevoked: row.is_revoked,
      revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
      lastSeenAt: row.last_seen_at.toISOString(),
    };
  });

  const io = getSocketIO();
  if (io) {
    io.to(`user:${userId}`).emit("e2ee:device_registered", {
      userId,
      deviceId: device.deviceId,
    });
    const audienceIds = await getPresenceAudienceUserIds(userId).catch(() => []);
    for (const peerId of audienceIds) {
      io.to(`user:${peerId}`).emit("e2ee:device_registered", {
        userId,
        deviceId: device.deviceId,
      });
    }
  }

  console.info("[E2EE] Device registered", {
    userId,
    deviceId: device.deviceId,
    availablePreKeys: device.availablePreKeys,
  });

  return device;
}

export async function listOwnDevices(userId: string): Promise<DeviceSummary[]> {
  const res = await query<{
    id: string;
    user_id: string;
    device_id: number;
    device_name: string;
    registration_id: number;
    identity_key: string;
    signed_prekey_id: number;
    available_prekeys: string;
    is_primary: boolean;
    is_revoked: boolean;
    revoked_at: Date | null;
    created_at: Date;
    last_seen_at: Date;
  }>(
    `SELECT
       d.id, d.user_id, d.device_id, d.device_name, d.registration_id,
       d.identity_key, d.signed_prekey_id, d.is_primary, d.is_revoked, d.revoked_at,
       d.created_at, d.last_seen_at,
       (
         SELECT COUNT(*)::text
         FROM device_one_time_prekeys pk
         WHERE pk.user_id = d.user_id AND pk.device_id = d.device_id AND pk.consumed_at IS NULL
       ) AS available_prekeys
     FROM user_devices d
     WHERE d.user_id = $1
     ORDER BY d.is_revoked ASC, d.is_primary DESC, d.last_seen_at DESC`,
    [userId]
  );

  return res.rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    registrationId: row.registration_id,
    identityKey: row.identity_key,
    signedPreKeyId: row.signed_prekey_id,
    availablePreKeys: Number(row.available_prekeys || 0),
    isPrimary: row.is_primary,
    isRevoked: row.is_revoked,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    lastSeenAt: row.last_seen_at.toISOString(),
  }));
}

export async function replenishDevicePreKeys(
  userId: string,
  deviceId: number,
  input: {
    signedPreKey?: SignedPreKeyPublicInput;
    oneTimePreKeys: PreKeyPublicInput[];
  }
): Promise<{ availablePreKeys: number }> {
  return withTransaction(async (client) => {
    const dev = await client.query<{ is_revoked: boolean }>(
      `SELECT is_revoked FROM user_devices WHERE user_id = $1 AND device_id = $2`,
      [userId, deviceId]
    );
    if (!dev.rowCount || dev.rowCount === 0) {
      throw new AppError("Device not registered", 404, "DEVICE_NOT_FOUND");
    }
    if (dev.rows[0].is_revoked) {
      throw new AppError("Device is revoked", 403, "DEVICE_REVOKED");
    }

    if (input.signedPreKey) {
      await client.query(
        `UPDATE user_devices
         SET signed_prekey_id = $3,
             signed_prekey_public = $4,
             signed_prekey_signature = $5,
             last_seen_at = NOW()
         WHERE user_id = $1 AND device_id = $2`,
        [
          userId,
          deviceId,
          input.signedPreKey.keyId,
          input.signedPreKey.publicKey,
          input.signedPreKey.signature,
        ]
      );
    }

    for (const pk of input.oneTimePreKeys) {
      await client.query(
        `INSERT INTO device_one_time_prekeys (user_id, device_id, key_id, public_key)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, device_id, key_id) DO NOTHING`,
        [userId, deviceId, pk.keyId, pk.publicKey]
      );
    }

    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM device_one_time_prekeys
       WHERE user_id = $1 AND device_id = $2 AND consumed_at IS NULL`,
      [userId, deviceId]
    );

    return { availablePreKeys: Number(countRes.rows[0]?.count || 0) };
  });
}

export async function revokeDevice(
  userId: string,
  deviceId: number
): Promise<{ deviceId: number; revokedAt: string }> {
  const revoked = await withTransaction(async (client) => {
    const res = await client.query<{ revoked_at: Date }>(
      `UPDATE user_devices
       SET is_revoked = TRUE, is_primary = FALSE, revoked_at = NOW()
       WHERE user_id = $1 AND device_id = $2
       RETURNING revoked_at`,
      [userId, deviceId]
    );

    if (!res.rowCount || res.rowCount === 0) {
      throw new AppError("Device not found", 404, "DEVICE_NOT_FOUND");
    }

    await client.query(
      `DELETE FROM device_one_time_prekeys
       WHERE user_id = $1 AND device_id = $2 AND consumed_at IS NULL`,
      [userId, deviceId]
    );

    return {
      deviceId,
      revokedAt: res.rows[0].revoked_at.toISOString(),
    };
  });

  const io = getSocketIO();
  if (io) {
    io.to(`user:${userId}`).emit("e2ee:device_revoked", {
      userId,
      deviceId,
      revokedAt: revoked.revokedAt,
    });
    const audienceIds = await getPresenceAudienceUserIds(userId).catch(() => []);
    for (const peerId of audienceIds) {
      io.to(`user:${peerId}`).emit("e2ee:device_revoked", {
        userId,
        deviceId,
        revokedAt: revoked.revokedAt,
      });
    }
  }

  return revoked;
}

export async function setPrimaryDevice(
  userId: string,
  deviceId: number,
  confirmTransfer = false
): Promise<DeviceSummary> {
  const updated = await withTransaction(async (client) => {
    const targetRes = await client.query<{
      id: string;
      is_revoked: boolean;
      is_primary: boolean;
    }>(
      `SELECT id, is_revoked, is_primary
       FROM user_devices
       WHERE user_id = $1 AND device_id = $2
       FOR UPDATE`,
      [userId, deviceId]
    );

    const target = targetRes.rows[0];
    if (!target) {
      throw new AppError("Device not found", 404, "DEVICE_NOT_FOUND");
    }
    if (target.is_revoked) {
      throw new AppError("Cannot promote a revoked device", 403, "DEVICE_REVOKED");
    }

    const existingPrimary = await client.query<{ device_id: number }>(
      `SELECT device_id
       FROM user_devices
       WHERE user_id = $1 AND is_primary = TRUE AND is_revoked = FALSE AND device_id != $2
       FOR UPDATE`,
      [userId, deviceId]
    );

    if (existingPrimary.rowCount && existingPrimary.rowCount > 0 && !confirmTransfer) {
      throw new AppError(
        "Explicit primary-device transfer confirmation is required",
        403,
        "PRIMARY_TRANSFER_CONFIRMATION_REQUIRED"
      );
    }

    await client.query(
      `UPDATE user_devices
       SET is_primary = FALSE
       WHERE user_id = $1 AND is_primary = TRUE AND device_id != $2`,
      [userId, deviceId]
    );

    const promoteRes = await client.query<{
      id: string;
      user_id: string;
      device_id: number;
      device_name: string;
      registration_id: number;
      identity_key: string;
      signed_prekey_id: number;
      is_primary: boolean;
      is_revoked: boolean;
      revoked_at: Date | null;
      created_at: Date;
      last_seen_at: Date;
    }>(
      `UPDATE user_devices
       SET is_primary = TRUE, last_seen_at = NOW()
       WHERE user_id = $1 AND device_id = $2
       RETURNING id, user_id, device_id, device_name, registration_id, identity_key,
                 signed_prekey_id, is_primary, is_revoked, revoked_at, created_at, last_seen_at`,
      [userId, deviceId]
    );

    const countRes = await client.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM device_one_time_prekeys
       WHERE user_id = $1 AND device_id = $2 AND consumed_at IS NULL`,
      [userId, deviceId]
    );

    const row = promoteRes.rows[0];
    return {
      id: row.id,
      userId: row.user_id,
      deviceId: row.device_id,
      deviceName: row.device_name,
      registrationId: row.registration_id,
      identityKey: row.identity_key,
      signedPreKeyId: row.signed_prekey_id,
      availablePreKeys: Number(countRes.rows[0]?.count || 0),
      isPrimary: row.is_primary,
      isRevoked: row.is_revoked,
      revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
      createdAt: row.created_at.toISOString(),
      lastSeenAt: row.last_seen_at.toISOString(),
    };
  });

  const io = getSocketIO();
  if (io) {
    io.to(`user:${userId}`).emit("e2ee:device_registered", {
      userId,
      deviceId: updated.deviceId,
    });
    const audienceIds = await getPresenceAudienceUserIds(userId).catch(() => []);
    for (const peerId of audienceIds) {
      io.to(`user:${peerId}`).emit("e2ee:device_registered", {
        userId,
        deviceId: updated.deviceId,
      });
    }
  }

  return updated;
}

export async function assertAuthorizedE2eePeer(
  requesterUserId: string,
  targetUserId: string
): Promise<void> {
  if (requesterUserId === targetUserId) {
    return;
  }

  const res = await query<{
    is_blocked: boolean;
    has_shared_conversation: boolean;
    is_mutual: boolean;
  }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM user_relationships ur
         WHERE ur.status = 'blocked'
           AND (
             (ur.user_one_id = $1 AND ur.user_two_id = $2)
             OR (ur.user_one_id = $2 AND ur.user_two_id = $1)
           )
       ) AS is_blocked,
       EXISTS (
         SELECT 1
         FROM conversation_participants cp1
         JOIN conversation_participants cp2
           ON cp2.conversation_id = cp1.conversation_id
         JOIN conversations c
           ON c.id = cp1.conversation_id
         WHERE cp1.user_id = $1
           AND cp2.user_id = $2
           AND (c.request_status IS NULL OR c.request_status != 'rejected')
       ) AS has_shared_conversation,
       EXISTS (
         SELECT 1 FROM mutual_friendships mf
         WHERE (mf.user_one_id = $1 AND mf.user_two_id = $2)
            OR (mf.user_one_id = $2 AND mf.user_two_id = $1)
       ) AS is_mutual`,
    [requesterUserId, targetUserId]
  );

  const row = res.rows[0];
  if (!row || row.is_blocked || (!row.has_shared_conversation && !row.is_mutual)) {
    throw new AppError(
      "You are not authorized to access this user's encryption bundle",
      403,
      "E2EE_PEER_NOT_AUTHORIZED"
    );
  }
}

export async function getPreKeyBundlesForUser(
  targetUserId: string,
  specificDeviceId?: number,
  consumePreKey = true,
  requesterUserId?: string
): Promise<DevicePreKeyBundle[]> {
  if (requesterUserId) {
    await assertAuthorizedE2eePeer(requesterUserId, targetUserId);
  }

  return withTransaction(async (client) => {
    const devRes = await client.query<{
      user_id: string;
      device_id: number;
      is_primary: boolean;
      registration_id: number;
      identity_key: string;
      signed_prekey_id: number;
      signed_prekey_public: string;
      signed_prekey_signature: string;
    }>(
      `SELECT user_id, device_id, is_primary, registration_id, identity_key,
              signed_prekey_id, signed_prekey_public, signed_prekey_signature
       FROM user_devices
       WHERE user_id = $1
         AND is_revoked = FALSE
         ${specificDeviceId ? "AND device_id = $2" : "AND is_primary = TRUE"}
       ORDER BY last_seen_at DESC
       ${specificDeviceId ? "" : "LIMIT 1"}`,
      specificDeviceId ? [targetUserId, specificDeviceId] : [targetUserId]
    );

    const bundles: DevicePreKeyBundle[] = [];
    for (const dev of devRes.rows) {
      let oneTimePreKey: { keyId: number; publicKey: string } | null = null;
      if (consumePreKey) {
        const pkRes = await client.query<{
          id: string;
          key_id: number;
          public_key: string;
        }>(
          `SELECT id, key_id, public_key
           FROM device_one_time_prekeys
           WHERE user_id = $1 AND device_id = $2 AND consumed_at IS NULL
           ORDER BY created_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          [targetUserId, dev.device_id]
        );

        if (pkRes.rows[0]) {
          await client.query(
            `UPDATE device_one_time_prekeys SET consumed_at = NOW() WHERE id = $1`,
            [pkRes.rows[0].id]
          );
          oneTimePreKey = {
            keyId: pkRes.rows[0].key_id,
            publicKey: pkRes.rows[0].public_key,
          };
        }
      }

      bundles.push({
        userId: dev.user_id,
        deviceId: dev.device_id,
        isPrimary: dev.is_primary,
        registrationId: dev.registration_id,
        identityKey: dev.identity_key,
        signedPreKey: {
          keyId: dev.signed_prekey_id,
          publicKey: dev.signed_prekey_public,
          signature: dev.signed_prekey_signature,
        },
        oneTimePreKey,
      });
    }

    if (bundles.length === 0) {
      console.warn("[E2EE] No active encryption devices found for user", {
        targetUserId,
        specificDeviceId: specificDeviceId ?? null,
      });
    }

    return bundles;
  });
}
