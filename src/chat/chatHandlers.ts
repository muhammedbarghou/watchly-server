import { Server, Socket } from 'socket.io';
import { SocketData } from '../auth/socketTypes';
import { getRoom } from '../rooms/roomState';
import { randomBytes } from 'crypto';

function newMessageId(): string {
  return `msg-${Date.now()}-${randomBytes(3).toString('hex')}`;
}

export function registerChatHandlers(_io: Server, socket: Socket): void {
  socket.on('chat_message', (payload: { text?: string; roomUid?: string }) => {
    const userId = (socket.data as SocketData).userId;
    const roomUid =
      (socket.data as SocketData).roomUid ?? payload?.roomUid?.trim();
    if (!roomUid) return;

    const room = getRoom(roomUid);
    const participant = room?.participants.get(userId);
    if (!room || !participant) return;

    const text = (payload?.text ?? '').trim();
    if (!text) return;

    // Cap message length for abuse prevention
    const clipped = text.slice(0, 2000);

    _io.to(roomUid).emit('chat_message', {
      id: newMessageId(),
      userId,
      username: participant.username,
      text: clipped,
      timestamp: Date.now(),
    });
  });
}
