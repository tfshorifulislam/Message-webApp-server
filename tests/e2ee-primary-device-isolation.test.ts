import http from "http";
import request from "supertest";
import { io as ioClient, Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { initializeSocketServer } from "../src/sockets";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();
const createdUserIds: string[] = [];
const createdConversationIds: string[] = [];

interface TestUser {
  id: string;
  email: string;
  token: string;
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `e2ee_multi_${runId}_${suffix}@example.com`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [
      `e2ee-multi-${runId}-${suffix}`,
      `Multi Test ${suffix}`,
      email,
      `em${runId}${suffix}`.slice(0, 30),
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, token: signAuthToken({ sub: id, email }) };
}

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function registerDevice(user: TestUser, deviceId: number, name: string) {
  const res = await request(app)
    .post("/api/e2ee/devices/register")
    .set(auth(user))
    .send({
      deviceId,
      deviceName: name,
      registrationId: 2000 + deviceId,
      identityKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      signedPreKey: {
        keyId: 1,
        publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        signature: "SIGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
      oneTimePreKeys: [
        { keyId: 1, publicKey: "PK1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
      ],
    });
  expect(res.status).toBe(201);
  return res.body.data;
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
});

afterAll(async () => {
  await pool.query(
    "DELETE FROM rate_limit_counters WHERE key LIKE 'rl:e2ee_bundle:%'"
  );
  if (createdConversationIds.length > 0) {
    await pool.query("DELETE FROM conversations WHERE id = ANY($1::uuid[])", [
      createdConversationIds,
    ]);
  }
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("Multi-device E2EE delivery & Socket.IO auth/reconnection", () => {
  it("returns prekey bundles for all active devices, removes primary-device endpoint, and delivers per-device envelopes over REST and Socket.IO", async () => {
    const httpServer = http.createServer(app);
    const ioServer = initializeSocketServer(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address() as { port: number };
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    let sockA: ClientSocket | null = null;
    let sockB1: ClientSocket | null = null;
    let sockB2: ClientSocket | null = null;

    try {
      const userA = await createUser("a");
      const userB = await createUser("b");
      const [first, second] = userA.id < userB.id ? [userA, userB] : [userB, userA];
      await pool.query(
        `INSERT INTO user_follows (follower_id, following_id)
         VALUES ($1, $2), ($2, $1)
         ON CONFLICT DO NOTHING`,
        [first.id, second.id]
      );

      const aDev = await registerDevice(userA, 11, "UserA Phone");
      const bDev1 = await registerDevice(userB, 201, "Phone 1");
      const bDev2 = await registerDevice(userB, 202, "Phone 2");
      const bDev3 = await registerDevice(userB, 203, "Phone 3 (revoked)");
      expect(aDev).not.toHaveProperty("isPrimary");
      expect(bDev1).not.toHaveProperty("isPrimary");
      expect(bDev2).not.toHaveProperty("isPrimary");
      expect(bDev3).not.toHaveProperty("isPrimary");

      // Primary transfer endpoint is removed
      const primaryRes = await request(app)
        .post("/api/e2ee/devices/202/primary")
        .set(auth(userB))
        .send({ confirmTransfer: true });
      expect(primaryRes.status).toBe(404);

      // Revoke device 203 -> excluded from peer bundles
      const revokeRes = await request(app)
        .delete("/api/e2ee/devices/203")
        .set(auth(userB));
      expect(revokeRes.status).toBe(200);

      // Peer bundle query returns all active devices (201 & 202), not 203
      const bundleRes = await request(app)
        .get(`/api/e2ee/users/${userB.id}/bundle`)
        .set(auth(userA));
      expect(bundleRes.status).toBe(200);
      const bundleDeviceIds = (
        bundleRes.body.data as Array<{ deviceId: number }>
      )
        .map((b) => b.deviceId)
        .sort((x, y) => x - y);
      expect(bundleDeviceIds).toEqual([201, 202]);

      const convRes = await request(app)
        .post("/api/conversations")
        .set(auth(userA))
        .send({ participantId: userB.id });
      expect(convRes.status).toBe(201);
      const convId = convRes.body.data.id as string;
      createdConversationIds.push(convId);

      const connectClient = (token: string, deviceId?: unknown) =>
        new Promise<ClientSocket>((resolve, reject) => {
          const client = ioClient(serverUrl, {
            transports: ["websocket"],
            auth: deviceId !== undefined ? { token, deviceId } : { token },
          });
          client.once("connect", () => resolve(client));
          client.once("connect_error", reject);
        });

      [sockA, sockB1, sockB2] = await Promise.all([
        connectClient(userA.token, 11),
        connectClient(userB.token, 201),
        connectClient(userB.token, 202),
      ]);

      await Promise.all([
        new Promise<void>((resolve) =>
          sockA!.emit("conversation:join", { conversationId: convId }, () => resolve())
        ),
        new Promise<void>((resolve) =>
          sockB1!.emit("conversation:join", { conversationId: convId }, () => resolve())
        ),
        new Promise<void>((resolve) =>
          sockB2!.emit("conversation:join", { conversationId: convId }, () => resolve())
        ),
      ]);

      const waitForEvent = (sock: ClientSocket, event: string) =>
        new Promise<{
          id: string;
          encryptedEnvelopes?: Array<{
            recipientUserId: string;
            recipientDeviceId: number;
            body: string;
          }>;
        }>((resolve) => {
          sock.once(event, resolve);
        });

      const pA = waitForEvent(sockA, "message:new");
      const pB1 = waitForEvent(sockB1, "message:new");
      const pB2 = waitForEvent(sockB2, "message:new");

      const plaintext = "Hello all active devices!";
      const envA = Buffer.from(`self:11:${plaintext}`).toString("base64");
      const envB1 = Buffer.from(`enc:201:${plaintext}`).toString("base64");
      const envB2 = Buffer.from(`enc:202:${plaintext}`).toString("base64");

      const sendRes = await request(app)
        .post(`/api/conversations/${convId}/messages`)
        .set(auth(userA))
        .send({
          content: "[Encrypted message]",
          messageType: "text",
          isEncrypted: true,
          encryptionVersion: 1,
          senderDeviceId: 11,
          encryptedEnvelopes: [
            { recipientUserId: userA.id, recipientDeviceId: 11, type: 9, body: envA },
            { recipientUserId: userB.id, recipientDeviceId: 201, type: 3, body: envB1 },
            { recipientUserId: userB.id, recipientDeviceId: 202, type: 3, body: envB2 },
          ],
        });
      expect(sendRes.status).toBe(201);

      const [evA, evB1, evB2] = await Promise.all([pA, pB1, pB2]);
      expect(evB1.encryptedEnvelopes).toHaveLength(1);
      expect(evB1.encryptedEnvelopes![0].recipientDeviceId).toBe(201);
      expect(Buffer.from(evB1.encryptedEnvelopes![0].body, "base64").toString("utf8")).toBe(
        `enc:201:${plaintext}`
      );

      expect(evB2.encryptedEnvelopes).toHaveLength(1);
      expect(evB2.encryptedEnvelopes![0].recipientDeviceId).toBe(202);
      expect(Buffer.from(evB2.encryptedEnvelopes![0].body, "base64").toString("utf8")).toBe(
        `enc:202:${plaintext}`
      );

      expect(evA.encryptedEnvelopes).toHaveLength(1);
      expect(evA.encryptedEnvelopes![0].recipientDeviceId).toBe(11);

      // REST history returns each device's respective envelope
      const hist1 = await request(app)
        .get(`/api/conversations/${convId}/messages`)
        .set(auth(userB))
        .set("x-e2ee-device-id", "201");
      expect(hist1.status).toBe(200);
      expect(hist1.body.data[0].encryptedEnvelopes).toHaveLength(1);
      expect(hist1.body.data[0].encryptedEnvelopes[0].recipientDeviceId).toBe(201);

      const hist2 = await request(app)
        .get(`/api/conversations/${convId}/messages`)
        .set(auth(userB))
        .set("x-e2ee-device-id", "202");
      expect(hist2.status).toBe(200);
      expect(hist2.body.data[0].encryptedEnvelopes).toHaveLength(1);
      expect(hist2.body.data[0].encryptedEnvelopes[0].recipientDeviceId).toBe(202);
    } finally {
      sockA?.disconnect();
      sockB1?.disconnect();
      sockB2?.disconnect();
      await new Promise<void>((resolve) => ioServer.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("allows authenticated Socket.IO connection and reconnection when deviceId is missing or non-numeric (UUID), while rejecting invalid JWTs", async () => {
    const httpServer = http.createServer(app);
    const ioServer = initializeSocketServer(httpServer);
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address() as { port: number };
    const serverUrl = `http://127.0.0.1:${addr.port}`;

    const socketsToClose: ClientSocket[] = [];
    try {
      const user = await createUser("sock");

      const connect = (token?: string, deviceId?: unknown) =>
        new Promise<ClientSocket>((resolve, reject) => {
          const client = ioClient(serverUrl, {
            transports: ["websocket"],
            reconnection: false,
            auth: {
              ...(token ? { token } : {}),
              ...(deviceId !== undefined ? { deviceId } : {}),
            },
          });
          socketsToClose.push(client);
          client.once("connect", () => resolve(client));
          client.once("connect_error", reject);
        });

      // Missing deviceId -> connects cleanly
      const noDevSock = await connect(user.token);
      expect(noDevSock.connected).toBe(true);
      noDevSock.disconnect();

      // UUID / invalid deviceId -> connects cleanly without disconnecting
      const uuidDevSock = await connect(
        user.token,
        "11111111-1111-4111-8111-111111111111"
      );
      expect(uuidDevSock.connected).toBe(true);
      uuidDevSock.disconnect();

      // Reconnect with numeric deviceId -> connects cleanly
      const reconnectSock = await connect(user.token, 301);
      expect(reconnectSock.connected).toBe(true);
      reconnectSock.disconnect();

      // Missing/invalid JWT -> rejected
      await expect(connect(undefined, 301)).rejects.toThrow();
      await expect(connect("invalid.jwt.token", 301)).rejects.toThrow();
    } finally {
      for (const s of socketsToClose) {
        s.disconnect();
      }
      await new Promise<void>((resolve) => ioServer.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
