/**
 * In-memory WebSocket presence store.
 *
 * Single-instance limitation: online presence is tracked in process memory
 * rather than Redis, so presence is scoped to a single Node.js instance and
 * resets on server restart.
 */
const onlineUsers = new Map<string, Set<string>>();

export function addOnlineSocket(userId: string, socketId: string): boolean {
  let sockets = onlineUsers.get(userId);
  const wasOffline = !sockets || sockets.size === 0;

  if (!sockets) {
    sockets = new Set<string>();
    onlineUsers.set(userId, sockets);
  }

  sockets.add(socketId);
  return wasOffline;
}

export function removeOnlineSocket(userId: string, socketId: string): boolean {
  const sockets = onlineUsers.get(userId);
  if (!sockets) {
    return false;
  }

  sockets.delete(socketId);
  if (sockets.size === 0) {
    onlineUsers.delete(userId);
    return true;
  }

  return false;
}

export function isUserOnline(userId: string): boolean {
  const sockets = onlineUsers.get(userId);
  return Boolean(sockets && sockets.size > 0);
}

export function getOnlineUserIds(): string[] {
  return Array.from(onlineUsers.keys());
}

export function clearAllOnlineUsers(): void {
  onlineUsers.clear();
}
