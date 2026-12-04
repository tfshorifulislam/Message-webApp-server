import { AccessToken, RoomServiceClient } from "livekit-server-sdk";
import config from "../../config";
import { AppError } from "../../utils/app-error";

export function isLiveKitConfigured(): boolean {
  return Boolean(
    config.livekit.apiKey &&
      config.livekit.apiSecret &&
      config.livekit.url
  );
}

export function assertLiveKitConfig(): {
  apiKey: string;
  apiSecret: string;
  url: string;
} {
  const missing: string[] = [];
  if (!config.livekit.apiKey) missing.push("LIVEKIT_API_KEY");
  if (!config.livekit.apiSecret) missing.push("LIVEKIT_API_SECRET");
  if (!config.livekit.url) missing.push("LIVEKIT_URL");

  if (missing.length > 0) {
    console.error("[LiveKit] Missing required environment variables", {
      missing,
    });
    throw new AppError(
      "Group calling (LiveKit) is not configured on the server",
      503,
      "LIVEKIT_NOT_CONFIGURED"
    );
  }
  return {
    apiKey: config.livekit.apiKey.trim(),
    apiSecret: config.livekit.apiSecret.trim(),
    url: config.livekit.url.trim().replace(/\/+$/, ""),
  };
}

export function buildGroupCallRoomName(
  conversationId: string,
  callId: string
): string {
  return `callink-group-${conversationId}-${callId}`;
}

export async function createLiveKitRoomToken(input: {
  roomName: string;
  userId: string;
  name: string;
  username: string;
  avatarUrl: string | null;
}): Promise<{ token: string; livekitUrl: string }> {
  const { apiKey, apiSecret, url } = assertLiveKitConfig();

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

export async function deleteLiveKitRoom(roomName: string): Promise<void> {
  if (!isLiveKitConfigured()) return;
  try {
    const client = new RoomServiceClient(
      toHttpUrl(config.livekit.url),
      config.livekit.apiKey,
      config.livekit.apiSecret
    );
    await client.deleteRoom(roomName);
  } catch (error) {
    console.warn("[LiveKit] Room cleanup warning", {
      roomName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
