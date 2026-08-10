import { Server, Socket } from 'socket.io';
import { SocketData } from '../auth/socketTypes';
import { findRoomBySocketId, getRoom } from '../rooms/roomState';

type SignalingPayload = {
  targetUserId: string;
  payload?: unknown;
  [key: string]: unknown;
};

export function registerSignalingHandlers(io: Server, socket: Socket): void {
  const relay = (event: string) => (data: SignalingPayload) => {
    const roomUid = (socket.data as SocketData).roomUid;
    const room = roomUid ? getRoom(roomUid) : findRoomBySocketId(socket.id);
    if (!room) return;

    const senderId = (socket.data as SocketData).userId;
    if (!room.participants.has(senderId)) return;

    const target = room.participants.get(data.targetUserId);
    if (!target) return;

    io.to(target.socketId).emit(event, {
      ...data,
      fromUserId: senderId,
    });
  };

  socket.on('rtc_offer', relay('rtc_offer'));
  socket.on('rtc_answer', relay('rtc_answer'));
  socket.on('rtc_ice_candidate', relay('rtc_ice_candidate'));
}
