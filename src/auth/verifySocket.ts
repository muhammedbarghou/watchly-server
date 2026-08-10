import { Socket } from 'socket.io';
import { supabase } from '../supabase';
import { SocketData } from './socketTypes';
import { registerSocketUser, unregisterSocketUser } from '../rooms/socketRegistry';

export async function verifySocket(
  socket: Socket,
  next: (err?: Error) => void
): Promise<void> {
  const token = socket.handshake.auth?.token as string | undefined;
  if (!token) {
    next(new Error('Missing auth token'));
    return;
  }

  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    next(new Error('Invalid or expired token'));
    return;
  }

  const socketData = socket.data as SocketData;
  socketData.userId = data.user.id;
  registerSocketUser(data.user.id, socket.id);

  socket.on('disconnect', () => {
    unregisterSocketUser(data.user.id, socket.id);
  });

  next();
}
