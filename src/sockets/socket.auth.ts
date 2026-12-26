import { Socket } from "socket.io";
import config from "../config";
import { query } from "../config/database";
import { verifySocketToken } from "../utils/jwt";

function parseCookieHeader(cookieHeader?: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) {
    return cookies;
  }

  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      cookies[key] = decodeURIComponent(val);
    }
  }

  return cookies;
}

export async function authenticateSocket(
  socket: Socket,
  next: (err?: Error) => void
): Promise<void> {
  try {
    const cookies = parseCookieHeader(socket.handshake.headers.cookie);
    const cookieToken = cookies[config.cookie.authName];
    const authToken =
      typeof socket.handshake.auth?.token === "string"
        ? socket.handshake.auth.token
        : undefined;

    const token = cookieToken || authToken;
    if (!token) {
      console.warn("[SocketAuth] Rejected handshake: missing token");
      next(new Error("Authentication required"));
      return;
    }

    const payload = verifySocketToken(token);

    const result = await query<{
      id: string;
      email: string;
      name: string;
      username: string;
      is_active: boolean;
    }>(
      "SELECT id, email, name, username, is_active FROM users WHERE id = $1",
      [payload.sub]
    );

    const user = result.rows[0];
    if (!user || !user.is_active) {
      console.warn("[SocketAuth] Rejected handshake: user not found or inactive", {
        userId: payload.sub,
      });
      next(new Error("Unauthorized socket user"));
      return;
    }

    socket.data.user = {
      id: user.id,
      email: user.email,
      name: user.name,
      username: user.username,
    };

    const rawDeviceId = socket.handshake.auth?.deviceId;
    const parsedDeviceId =
      typeof rawDeviceId === "number"
        ? rawDeviceId
        : typeof rawDeviceId === "string"
          ? Number(rawDeviceId)
          : NaN;
    if (
      Number.isInteger(parsedDeviceId) &&
      parsedDeviceId >= 1 &&
      parsedDeviceId <= 2_147_483_647
    ) {
      socket.data.deviceId = parsedDeviceId;
    }

    next();
  } catch (err) {
    console.warn("[SocketAuth] Rejected handshake: invalid or expired token", {
      error: err instanceof Error ? err.message : "unknown",
    });
    next(new Error("Invalid or expired authentication token"));
  }
}
