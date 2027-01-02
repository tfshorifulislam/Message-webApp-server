import http from "k6/http";
import ws from "k6/ws";
import { check, group, sleep } from "k6";
import { Counter, Trend } from "k6/metrics";

/**
 * QMeet Backend Load Test (100 / 300 / 500 Concurrent VUs)
 *
 * Usage (against STAGING ONLY):
 *   k6 run -e BASE_URL=https://your-staging.onrender.com \
 *          -e TARGET_VUS=100 \
 *          -e TEST_JWTS="jwt1,jwt2,..." \
 *          -e TEST_CONVERSATION_ID="<uuid>" \
 *          -e TEST_STATUS_ID="<uuid>" \
 *          tests/load/qmeet-load.js
 */

const BASE_URL = (__ENV.BASE_URL || "http://localhost:8000").replace(/\/+$/, "");
const WS_URL = BASE_URL.replace(/^http/, "ws") + "/socket.io/?EIO=4&transport=websocket";
const TARGET_VUS = Number(__ENV.TARGET_VUS || 100);
const HOLD_DURATION = __ENV.HOLD_DURATION || "5m";
const TEST_JWTS = (__ENV.TEST_JWTS || "").split(",").map((s) => s.trim()).filter(Boolean);
const TEST_CONVERSATION_ID = __ENV.TEST_CONVERSATION_ID || "";
const TEST_STATUS_ID = __ENV.TEST_STATUS_ID || "";
const TEST_TARGET_USER_ID = __ENV.TEST_TARGET_USER_ID || "";

const http4xxCount = new Counter("qmeet_http_4xx");
const http5xxCount = new Counter("qmeet_http_5xx");
const timeoutCount = new Counter("qmeet_timeouts");
const socketDisconnects = new Counter("qmeet_socket_disconnects");
const apiLatency = new Trend("qmeet_api_latency_ms");

function buildStages(target) {
  if (target === 50) {
    return [
      { duration: "30s", target: 50 },
      { duration: HOLD_DURATION, target: 50 },
      { duration: "15s", target: 0 },
    ];
  }
  if (target === 100) {
    return [
      { duration: "1m", target: 100 },
      { duration: HOLD_DURATION, target: 100 },
      { duration: "30s", target: 0 },
    ];
  }
  if (target === 250) {
    return [
      { duration: "1m", target: 100 },
      { duration: "1m", target: 250 },
      { duration: HOLD_DURATION, target: 250 },
      { duration: "30s", target: 0 },
    ];
  }
  if (target === 300) {
    return [
      { duration: "1m", target: 100 },
      { duration: "2m", target: 300 },
      { duration: HOLD_DURATION, target: 300 },
      { duration: "30s", target: 0 },
    ];
  }
  return [
    { duration: "1m", target: 100 },
    { duration: "2m", target: 300 },
    { duration: "2m", target: 500 },
    { duration: HOLD_DURATION, target: 500 },
    { duration: "1m", target: 0 },
  ];
}

export const options = {
  stages: buildStages(TARGET_VUS),
  thresholds: {
    http_req_failed: [
      { threshold: "rate<0.05", abortOnFail: true, delayAbortEval: "15s" },
    ],
    http_req_duration: ["p(95)<800", "p(99)<1500"],
  },
};

function recordResponse(res) {
  apiLatency.add(res.timings.duration);
  if (res.status === 0) {
    timeoutCount.add(1);
  } else if (res.status >= 400 && res.status < 500) {
    http4xxCount.add(1);
  } else if (res.status >= 500) {
    http5xxCount.add(1);
  }
}

function uuidv4() {
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  const r8 = ((Math.floor(Math.random() * 0x10000) & 0x0fff) | 0x4000).toString(16);
  const r12 = ((Math.floor(Math.random() * 0x10000) & 0x3fff) | 0x8000).toString(16);
  return `${hex()}${hex()}-${hex()}-${r8}-${r12}-${hex()}${hex()}${hex()}`;
}

export default function () {
  if (TEST_JWTS.length === 0) {
    throw new Error("TEST_JWTS env var is required (comma-separated test user JWTs)");
  }
  const jwt = TEST_JWTS[(__VU - 1) % TEST_JWTS.length];
  const headers = {
    Authorization: `Bearer ${jwt}`,
    "Content-Type": "application/json",
    "X-Forwarded-For": `10.0.${Math.floor(__VU / 250)}.${(__VU % 250) + 1}`,
  };

  group("1. Profile & Notifications (reads)", () => {
    const meRes = http.get(`${BASE_URL}/api/auth/me`, { headers, timeout: "10s" });
    recordResponse(meRes);
    check(meRes, { "auth/me 200": (r) => r.status === 200 });

    const notifRes = http.get(`${BASE_URL}/api/notifications?limit=10`, { headers, timeout: "10s" });
    recordResponse(notifRes);
    check(notifRes, { "notifications 200": (r) => r.status === 200 });
  });

  sleep(1);

  group("2. Feed & Status Reads", () => {
    const feedRes = http.get(`${BASE_URL}/api/feed?limit=10`, { headers, timeout: "10s" });
    recordResponse(feedRes);
    check(feedRes, { "feed 200": (r) => r.status === 200 });

    if (TEST_STATUS_ID) {
      const statusRes = http.get(`${BASE_URL}/api/statuses/${TEST_STATUS_ID}`, { headers, timeout: "10s" });
      recordResponse(statusRes);
      const commentsRes = http.get(`${BASE_URL}/api/posts/${TEST_STATUS_ID}/comments?limit=10`, { headers, timeout: "10s" });
      recordResponse(commentsRes);
    }
  });

  sleep(1);

  group("3. Messaging Reads & Occasional Writes", () => {
    if (TEST_CONVERSATION_ID) {
      const histRes = http.get(
        `${BASE_URL}/api/conversations/${TEST_CONVERSATION_ID}/messages?limit=10`,
        { headers, timeout: "10s" }
      );
      recordResponse(histRes);
      check(histRes, { "message history 200": (r) => r.status === 200 });

      // ~20% of iterations send a test message with a unique clientMessageId
      if (__ITER % 5 === 0 && TEST_TARGET_USER_ID) {
        const msgRes = http.post(
          `${BASE_URL}/api/conversations/${TEST_CONVERSATION_ID}/messages`,
          JSON.stringify({
            content: `[k6-load] vu=${__VU} iter=${__ITER}`,
            messageType: "text",
            isEncrypted: true,
            senderDeviceId: 1,
            encryptedEnvelopes: [
              {
                recipientUserId: TEST_TARGET_USER_ID,
                recipientDeviceId: 1,
                type: 1,
                body: `k6-load-payload-${__VU}-${__ITER}`,
              },
            ],
            clientMessageId: uuidv4(),
          }),
          { headers, timeout: "10s" }
        );
        recordResponse(msgRes);
      }
    }
  });

  // ~5% of iterations create a test text status, like, comment, or follow (respecting quotas)
  if (__ITER % 20 === 0 && __ENV.ENABLE_STATUS_WRITES === "true") {
    const stRes = http.post(
      `${BASE_URL}/api/statuses`,
      JSON.stringify({ textContent: `[k6-load] vu=${__VU} iter=${__ITER}` }),
      { headers, timeout: "10s" }
    );
    recordResponse(stRes);

    const createdStatusId = stRes.json("data.id") || TEST_STATUS_ID;
    if (createdStatusId) {
      const likeRes = http.post(
        `${BASE_URL}/api/statuses/${createdStatusId}/reactions`,
        JSON.stringify({ reaction: "love" }),
        { headers, timeout: "10s" }
      );
      recordResponse(likeRes);

      const commentRes = http.post(
        `${BASE_URL}/api/posts/${createdStatusId}/comments`,
        JSON.stringify({ content: `[k6-load] comment vu=${__VU}` }),
        { headers, timeout: "10s" }
      );
      recordResponse(commentRes);
    }
  }

  if (__ITER % 30 === 0 && __ENV.ENABLE_FOLLOW_WRITES === "true" && TEST_TARGET_USER_ID) {
    const followRes = http.post(
      `${BASE_URL}/api/follows/${TEST_TARGET_USER_ID}`,
      null,
      { headers, timeout: "10s" }
    );
    recordResponse(followRes);
  }

  // Socket.IO connection + auth + ping/disconnect check on first iteration per VU
  if (__ITER === 0) {
    const sockRes = http.get(`${BASE_URL}/api/auth/socket-token`, { headers, timeout: "10s" });
    recordResponse(sockRes);
    const socketToken = sockRes.json("data.token");
    if (socketToken) {
      const wsRes = ws.connect(WS_URL, {}, (socket) => {
        socket.on("open", () => {
          // Engine.IO v4 / Socket.IO connect packet with auth token
          socket.send(`40${JSON.stringify({ token: socketToken })}`);
          socket.setTimeout(() => socket.close(), 3000);
        });
        socket.on("error", () => socketDisconnects.add(1));
      });
      check(wsRes, { "ws handshake 101": (r) => r && r.status === 101 });
    }
  }

  sleep(1 + Math.random() * 2);
}
