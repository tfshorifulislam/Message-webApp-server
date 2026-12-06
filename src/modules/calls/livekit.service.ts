import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import config from "../../config";
import { AppError } from "../../utils/app-error";

export type LiveKitScope = "group" | "direct";

function getLiveKitConfigByScope(scope: LiveKitScope) {
  return scope === "direct" ? config.livekitDirect : config.livekit;
}

export function isLiveKitConfigured(scope: LiveKitScope = "group"): boolean {
  const lk = getLiveKitConfigByScope(scope);
  return Boolean(lk.apiKey && lk.apiSecret && lk.url);
}

export function assertLiveKitConfig(scope: LiveKitScope = "group"): {
  apiKey: string;
  apiSecret: string;
  url: string;
} {
  const lk = getLiveKitConfigByScope(scope);
  const suffix = scope === "direct" ? "_1" : "";
  const missing: string[] = [];
  if (!lk.apiKey) missing.push(`LIVEKIT_API_KEY${suffix}`);
  if (!lk.apiSecret) missing.push(`LIVEKIT_API_SECRET${suffix}`);
  if (!lk.url) missing.push(`LIVEKIT_URL${suffix}`);

  if (missing.length > 0) {
    console.error("[LiveKit] Missing required environment variables", {
      scope,
      missing,
    });
    throw new AppError(
      scope === "direct"
        ? "1-to-1 calling (LiveKit) is not configured on the server"
        : "Group calling (LiveKit) is not configured on the server",
      503,
      "LIVEKIT_NOT_CONFIGURED"
    );
  }
  return {
    apiKey: lk.apiKey.trim(),
    apiSecret: lk.apiSecret.trim(),
    url: lk.url.trim().replace(/\/+$/, ""),
  };
}

export function buildGroupCallRoomName(
  conversationId: string,
  callId: string
): string {
  return `callink-group-${conversationId}-${callId}`;
}

export function buildDirectCallRoomName(
  conversationId: string,
  callId: string
): string {
  return `callink-direct-${conversationId}-${callId}`;
}

export async function createLiveKitRoomToken(
  input: {
    roomName: string;
    userId: string;
    name: string;
    username: string;
    avatarUrl: string | null;
  },
  scope: LiveKitScope = "group"
): Promise<{ token: string; livekitUrl: string }> {
  const { apiKey, apiSecret, url } = assertLiveKitConfig(scope);

  try {
    const ttl = "4h";
    const at = new AccessToken(apiKey, apiSecret, {
      identity: input.userId,
      name: input.name,
      metadata: JSON.stringify({
        userId: input.userId,
        name: input.name,
        username: input.username,
        avatarUrl: input.avatarUrl,
      }),
      ttl,
    });

    at.addGrant({
      roomJoin: true,
      room: input.roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    const token = await at.toJwt();
    console.info("[LiveKit] Token generated", {
      scope,
      roomName: input.roomName,
      identity: input.userId,
      issPrefix: `${apiKey.slice(0, 6)}...`,
      ttl,
      livekitUrl: url,
    });

    return {
      token,
      livekitUrl: url,
    };
  } catch (error) {
    console.error("[LiveKit] Token generation failed", {
      scope,
      roomName: input.roomName,
      identity: input.userId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

function toHttpUrl(livekitUrl: string): string {
  if (livekitUrl.startsWith("wss://")) {
    return `https://${livekitUrl.slice("wss://".length)}`;
  }
  if (livekitUrl.startsWith("ws://")) {
    return `http://${livekitUrl.slice("ws://".length)}`;
  }
  return livekitUrl;
}

export async function deleteLiveKitRoom(
  roomName: string,
  scope: LiveKitScope = "group"
): Promise<void> {
  if (!isLiveKitConfigured(scope)) return;
  const lk = getLiveKitConfigByScope(scope);
  try {
    const client = new RoomServiceClient(
      toHttpUrl(lk.url),
      lk.apiKey,
      lk.apiSecret
    );
    await client.deleteRoom(roomName);
  } catch (error) {
    console.warn("[LiveKit] Room cleanup warning", {
      scope,
      roomName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
