import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import { config } from './config';
import { verifySocket } from './auth/verifySocket';
import { registerRoomHandlers } from './rooms/roomHandlers';
import { registerChatHandlers } from './chat/chatHandlers';
import { registerReactionHandlers } from './chat/reactionHandlers';
import { registerSignalingHandlers } from './rtc/signalingHandlers';

const app = express();
app.use(cors({ origin: config.corsOrigin }));
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: config.corsOrigin },
});

io.use(verifySocket);

io.on('connection', (socket) => {
  registerRoomHandlers(io, socket);
  registerChatHandlers(io, socket);
  registerReactionHandlers(io, socket);
  registerSignalingHandlers(io, socket);
});

httpServer.listen(config.port, () => {
  console.log(`Watchly realtime server listening on :${config.port}`);
});
