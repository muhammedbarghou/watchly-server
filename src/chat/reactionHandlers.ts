import { Server, Socket } from 'socket.io';
import { SocketData } from '../auth/socketTypes';
import { getRoom } from '../rooms/roomState';
import {
  checkRateLimit,
  REACTION_RATE_LIMIT,
  REACTION_RATE_WINDOW_MS,
} from '../util/rateLimit';

export const REACTION_EMOJIS = ['🔥', '😂', '❤️', '👏', '😮', '😢'] as const;

const ALLOWED = new Set<string>(REACTION_EMOJIS);

export function registerReactionHandlers(_io: Server, socket: Socket): void {
  socket.on('send_reaction', (payload: { emoji?: string }) => {
    const userId = (socket.data as SocketData).userId;
    const roomUid = (socket.data as SocketData).roomUid;
    if (!roomUid) return;

    const room = getRoom(roomUid);
    const participant = room?.participants.get(userId);
    if (!room || !participant) return;

    const emoji = payload?.emoji;
    if (!emoji || !ALLOWED.has(emoji)) return;

    const rateKey = `react:${userId}:${roomUid}`;
    if (!checkRateLimit(rateKey, REACTION_RATE_LIMIT, REACTION_RATE_WINDOW_MS)) {
      return;
    }

    _io.to(roomUid).emit('reaction_received', {
      userId,
      emoji,
      timestamp: Date.now(),
    });
  });
}
