import { Socket } from 'socket.io';

export type SocketData = {
  userId: string;
  roomUid?: string;
};

export type AppSocket = Socket & { data: SocketData };
