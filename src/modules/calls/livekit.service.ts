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
  if (!isLiveKitConfigured()) {
    throw new AppError(
      "Group calling (LiveKit) is not configured on the server",
      503,
      "LIVEKIT_NOT_CONFIGURED"
    );
  }
  return {
    apiKey: config.livekit.apiKey,
    apiSecret: config.livekit.apiSecret,
    url: config.livekit.url,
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

  const at = new AccessToken(apiKey, apiSecret, {
    identity: input.userId,
    name: input.name,
    metadata: JSON.stringify({
      userId: input.userId,
      name: input.name,
      username: input.username,
      avatarUrl: input.avatarUrl,
    }),
    ttl: "4h",
  });

  at.addGrant({
    roomJoin: true,
    room: input.roomName,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });

  const token = await at.toJwt();
  return {
    token,
    livekitUrl: url,
  };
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
  } catch {
    // Room may already be closed or empty on LiveKit Cloud
  }
}
