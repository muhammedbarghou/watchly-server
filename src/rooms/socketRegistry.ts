/** Maps authenticated userId → current socket.id (for targeting users not yet in a room). */
const userSockets = new Map<string, string>();

export function registerSocketUser(userId: string, socketId: string): void {
  userSockets.set(userId, socketId);
}

export function unregisterSocketUser(userId: string, socketId: string): void {
  if (userSockets.get(userId) === socketId) {
    userSockets.delete(userId);
  }
}

export function getSocketIdForUser(userId: string): string | undefined {
  return userSockets.get(userId);
}
