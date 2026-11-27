import { Server, Socket } from 'socket.io';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { supabase } from '../supabase';
import { SocketData } from '../auth/socketTypes';
import { getSocketIdForUser } from './socketRegistry';
import {
  addPendingApproval,
  addPendingRequest,
  consumePendingApproval,
  deleteRoom,
  findRoomBySocketId,
  getAllRooms,
  getPublicRoomCounts,
  getRoom,
  hasPendingApproval,
  removePendingRequest,
  setRoom,
} from './roomState';
import {
  computePlaybackPosition,
  ErrorCodes,
  Participant,
  QueueItem,
  RoomError,
  RoomState,
  RoomVisibility,
  toPublicParticipant,
  toPublicRoomState,
} from './types';
import { getIceConfig, STUN_ONLY_ICE_CONFIG } from '../rtc/iceConfig';
import {
  checkRateLimit,
  JOIN_RATE_LIMIT,
  JOIN_RATE_WINDOW_MS,
  SYNC_PING_RATE_LIMIT,
  SYNC_PING_RATE_WINDOW_MS,
} from '../util/rateLimit';

const QUEUE_MAX_ITEMS = 20;
const QUEUE_ADVANCE_COOLDOWN_MS = 2_000;

type DbRoom = {
  id: string;
  uid: string;
  name: string | null;
  created_by: string;
  video_url: string;
  password_hash: string | null;
  is_private: boolean;
  visibility: RoomVisibility;
  status: string;
  max_participants: number;
};

type DbUser = {
  id: string;
  username: string;
  avatar_url: string | null;
};

let heartbeatStarted = false;

function broadcastPublicRoomCount(io: Server, room: RoomState): void {
  if (room.visibility !== 'public') return;
  io.emit('public_room_count', {
    roomUid: room.roomUid,
    participantCount: room.participants.size,
  });
}

function broadcastPublicRoomClosed(
  io: Server,
  roomUid: string,
  visibility: RoomVisibility
): void {
  if (visibility !== 'public') return;
  io.emit('public_room_count', {
    roomUid,
    participantCount: 0,
  });
}

function emitError(socket: Socket, code: string, message: string): void {
  const payload: RoomError = { code, message };
  socket.emit('error', payload);
}

function getUserId(socket: Socket): string {
  return (socket.data as SocketData).userId;
}

function getRoomUid(socket: Socket): string | undefined {
  return (socket.data as SocketData).roomUid;
}

function setRoomUid(socket: Socket, roomUid: string | undefined): void {
  (socket.data as SocketData).roomUid = roomUid;
}

function requireAdmin(socket: Socket, room: RoomState): Participant | null {
  const userId = getUserId(socket);
  const participant = room.participants.get(userId);
  if (!participant || participant.role !== 'admin') {
    emitError(socket, ErrorCodes.FORBIDDEN, 'Only the room admin can perform this action.');
    return null;
  }
  return participant;
}

function requireQueueMutator(socket: Socket, room: RoomState): Participant | null {
  const participant = room.participants.get(getUserId(socket));
  if (!participant || (participant.role !== 'admin' && !participant.queueControl)) {
    emitError(socket, ErrorCodes.FORBIDDEN, 'You do not have queue control.');
    return null;
  }
  return participant;
}

function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function newQueueItemId(): string {
  return `q-${Date.now()}-${randomBytes(3).toString('hex')}`;
}

function emitQueueState(io: Server, room: RoomState): void {
  io.to(room.roomUid).emit('queue_state', {
    videoUrl: room.videoUrl,
    queue: room.queue,
  });
}

function emitPlaybackSync(
  io: Server,
  room: RoomState,
  options?: { includeVideoUrl?: boolean; toSocket?: Socket }
): void {
  const payload = {
    status: room.playback.status,
    positionMs: room.playback.positionMs,
    serverTime: room.playback.serverTime,
    ...(options?.includeVideoUrl ? { videoUrl: room.videoUrl } : {}),
  };
  if (options?.toSocket) {
    options.toSocket.emit('playback_sync', payload);
    return;
  }
  io.to(room.roomUid).emit('playback_sync', payload);
}

function advanceQueue(io: Server, room: RoomState): boolean {
  if (room.queue.length === 0) return false;
  const now = Date.now();
  if (now - room.lastQueueAdvanceAt < QUEUE_ADVANCE_COOLDOWN_MS) return false;

  const next = room.queue.shift() as QueueItem;
  room.videoUrl = next.url;
  room.lastQueueAdvanceAt = now;
  room.playback = {
    status: 'playing',
    positionMs: 0,
    serverTime: now,
  };
  emitQueueState(io, room);
  emitPlaybackSync(io, room, { includeVideoUrl: true });
  return true;
}

function promoteFallbackAdmin(room: RoomState): Participant | null {
  const remaining = [...room.participants.values()];
  if (remaining.length === 0) return null;
  const longestPresent = remaining.sort((a, b) => a.joinedAt - b.joinedAt)[0];
  longestPresent.role = 'admin';
  longestPresent.playbackControl = true;
  longestPresent.queueControl = true;
  room.adminId = longestPresent.userId;
  return longestPresent;
}

async function fetchDbRoom(roomUid: string): Promise<DbRoom | null> {
  const { data, error } = await supabase
    .from('rooms')
    .select(
      'id, uid, name, created_by, video_url, password_hash, is_private, visibility, status, max_participants'
    )
    .eq('uid', roomUid)
    .maybeSingle();

  if (error || !data) return null;
  const row = data as DbRoom;
  if (
    row.visibility !== 'public' &&
    row.visibility !== 'friends' &&
    row.visibility !== 'private'
  ) {
    row.visibility = row.is_private ? 'private' : 'friends';
  }
  return row;
}

async function fetchDbUser(userId: string): Promise<DbUser | null> {
  const { data, error } = await supabase
    .from('users')
    .select('id, username, avatar_url')
    .eq('id', userId)
    .maybeSingle();

  if (error || !data) return null;
  return data as DbUser;
}

type NotificationType = 'room_invite' | 'access_approved' | 'access_denied';

async function notifyUser(
  userId: string,
  type: NotificationType,
  payload: Record<string, unknown>
): Promise<void> {
  const { error } = await supabase.from('notifications').insert({
    user_id: userId,
    type,
    payload,
  });
  if (error) {
    console.error('[notifications] insert failed', error);
  }
}

async function recordRoomHistoryJoin(userId: string, dbRoomId: string): Promise<void> {
  const { error } = await supabase.from('room_history').insert({
    user_id: userId,
    room_id: dbRoomId,
  });
  if (error) console.error('[room_history] join insert failed', error);
}

async function recordRoomHistoryLeave(userId: string, dbRoomId: string): Promise<void> {
  const { data, error: selectError } = await supabase
    .from('room_history')
    .select('id')
    .eq('user_id', userId)
    .eq('room_id', dbRoomId)
    .is('left_at', null)
    .order('joined_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (selectError) {
    console.error('[room_history] leave lookup failed', selectError);
    return;
  }
  if (!data) return;

  const { error } = await supabase
    .from('room_history')
    .update({ left_at: new Date().toISOString() })
    .eq('id', data.id);
  if (error) console.error('[room_history] leave update failed', error);
}

async function isBanned(dbRoomId: string, userId: string): Promise<boolean> {
  const { data, error } = await supabase
    .from('room_bans')
    .select('user_id')
    .eq('room_id', dbRoomId)
    .eq('user_id', userId)
    .maybeSingle();

  if (error) return false;
  return Boolean(data);
}

/** Persist closed status so the room drops from friends' live feeds. */
async function closeDbRoom(roomUid: string): Promise<void> {
  const { error } = await supabase
    .from('rooms')
    .update({ status: 'closed' })
    .eq('uid', roomUid)
    .eq('status', 'active');

  if (error) {
    console.error('[rooms] failed to close room', roomUid, error.message);
  }
}

/** Dissolve an in-memory room after closing it in Postgres. */
function dissolveRoom(io: Server, room: RoomState, exceptUserId?: string): void {
  for (const participant of room.participants.values()) {
    if (exceptUserId && participant.userId === exceptUserId) continue;
    void recordRoomHistoryLeave(participant.userId, room.dbRoomId);
    const targetSocket = io.sockets.sockets.get(participant.socketId);
    if (targetSocket) {
      emitError(targetSocket, ErrorCodes.ROOM_CLOSED, 'This room is closed.');
      setRoomUid(targetSocket, undefined);
      void targetSocket.leave(room.roomUid);
    }
  }
  deleteRoom(room.roomUid);
  broadcastPublicRoomClosed(io, room.roomUid, room.visibility);
}

function ensureHeartbeat(io: Server): void {
  if (heartbeatStarted) return;
  heartbeatStarted = true;

  setInterval(() => {
    const now = Date.now();
    for (const room of getAllRooms()) {
      if (room.participants.size === 0) continue;

      const positionMs = computePlaybackPosition(room.playback, now);
      if (room.playback.status === 'playing') {
        room.playback = {
          status: 'playing',
          positionMs,
          serverTime: now,
        };
      }

      io.to(room.roomUid).emit('playback_sync', {
        status: room.playback.status,
        positionMs: room.playback.positionMs,
        serverTime: room.playback.serverTime,
      });
    }
  }, 5_000).unref(); // the HTTP server keeps the process alive; this lets tests exit
}

function removeParticipant(io: Server, socket: Socket): void {
  const roomUid = getRoomUid(socket) ?? findRoomBySocketId(socket.id)?.roomUid;
  if (!roomUid) return;

  const room = getRoom(roomUid);
  if (!room) {
    setRoomUid(socket, undefined);
    return;
  }

  const userId = getUserId(socket);
  const participant = room.participants.get(userId);
  if (!participant || participant.socketId !== socket.id) {
    // Stale socket or reconnected under a new socket — ignore if not the current entry
    if (participant && participant.socketId !== socket.id) {
      setRoomUid(socket, undefined);
      return;
    }
  }

  void recordRoomHistoryLeave(userId, room.dbRoomId);

  const wasAdmin = room.adminId === userId;
  const wasCreator = room.createdBy === userId;
  room.participants.delete(userId);
  void socket.leave(roomUid);
  setRoomUid(socket, undefined);

  if (room.participants.size === 0) {
    const visibility = room.visibility;
    deleteRoom(roomUid);
    void closeDbRoom(roomUid);
    broadcastPublicRoomClosed(io, roomUid, visibility);
    return;
  }

  // Creator leaving ends the session — no longer "live" for friends.
  if (wasCreator) {
    void closeDbRoom(roomUid);
    dissolveRoom(io, room);
    return;
  }

  if (wasAdmin) {
    const newAdmin = promoteFallbackAdmin(room);
    if (newAdmin) {
      io.to(roomUid).emit('admin_changed', { newAdminId: newAdmin.userId });
    }
  }

  io.to(roomUid).emit('user_left', { userId });
  broadcastPublicRoomCount(io, room);
}

async function forceRemoveUser(
  io: Server,
  room: RoomState,
  targetUserId: string,
  reason: 'kicked' | 'banned'
): Promise<void> {
  const target = room.participants.get(targetUserId);
  if (!target) return;

  void recordRoomHistoryLeave(targetUserId, room.dbRoomId);

  const targetSocket = io.sockets.sockets.get(target.socketId);
  if (targetSocket) {
    targetSocket.emit(reason === 'banned' ? 'user_banned' : 'user_kicked', {
      userId: targetUserId,
    });
    setRoomUid(targetSocket, undefined);
    void targetSocket.leave(room.roomUid);
  }

  room.participants.delete(targetUserId);
  io.to(room.roomUid).emit('user_left', { userId: targetUserId });

  if (room.participants.size === 0) {
    const visibility = room.visibility;
    const roomUid = room.roomUid;
    deleteRoom(room.roomUid);
    broadcastPublicRoomClosed(io, roomUid, visibility);
    return;
  }

  broadcastPublicRoomCount(io, room);
}

export function registerRoomHandlers(io: Server, socket: Socket): void {
  ensureHeartbeat(io);

  socket.on('join_room', async (payload: { roomUid: string; password?: string }) => {
    const userId = getUserId(socket);
    const roomUid = payload?.roomUid?.trim();
    if (!roomUid) {
      emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
      return;
    }

    const rateKey = `join:${userId}:${roomUid}`;
    if (!checkRateLimit(rateKey, JOIN_RATE_LIMIT, JOIN_RATE_WINDOW_MS)) {
      emitError(socket, ErrorCodes.RATE_LIMITED, 'Too many join attempts. Try again later.');
      return;
    }

    const dbRoom = await fetchDbRoom(roomUid);
    if (!dbRoom) {
      emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
      return;
    }

    if (dbRoom.status === 'closed') {
      emitError(socket, ErrorCodes.ROOM_CLOSED, 'This room is closed.');
      return;
    }

    if (await isBanned(dbRoom.id, userId)) {
      emitError(socket, ErrorCodes.BANNED, 'You are banned from this room.');
      return;
    }

    let room = getRoom(roomUid);
    const alreadyInRoom = room?.participants.has(userId) ?? false;

    if (dbRoom.visibility !== 'public' && dbRoom.is_private && !alreadyInRoom) {
      const approved = hasPendingApproval(roomUid, userId);
      if (approved) {
        consumePendingApproval(roomUid, userId);
      } else {
        const password = payload.password ?? '';
        if (!dbRoom.password_hash || !(await bcrypt.compare(password, dbRoom.password_hash))) {
          emitError(
            socket,
            ErrorCodes.BAD_PASSWORD,
            password ? 'Incorrect password.' : 'This room requires a password.'
          );
          return;
        }
      }
    }

    if (
      room &&
      !alreadyInRoom &&
      room.participants.size >= room.maxParticipants
    ) {
      emitError(socket, ErrorCodes.ROOM_FULL, 'This room is full.');
      return;
    }

    if (!room && dbRoom.max_participants <= 0) {
      emitError(socket, ErrorCodes.ROOM_FULL, 'This room is full.');
      return;
    }

    const dbUser = await fetchDbUser(userId);
    if (!dbUser) {
      emitError(socket, ErrorCodes.FORBIDDEN, 'User profile not found.');
      return;
    }

    // Leave any previous room first
    if (getRoomUid(socket) && getRoomUid(socket) !== roomUid) {
      removeParticipant(io, socket);
    }

    if (!room) {
      room = {
        roomUid: dbRoom.uid,
        dbRoomId: dbRoom.id,
        name: dbRoom.name,
        createdBy: dbRoom.created_by,
        adminId: dbRoom.created_by,
        videoUrl: dbRoom.video_url,
        maxParticipants: dbRoom.max_participants,
        isPrivate: dbRoom.is_private,
        visibility: dbRoom.visibility,
        playback: {
          status: 'paused',
          positionMs: 0,
          serverTime: Date.now(),
        },
        participants: new Map(),
        queue: [],
        lastQueueAdvanceAt: 0,
      };
      setRoom(roomUid, room);
    }

    if (!alreadyInRoom && room.participants.size >= room.maxParticipants) {
      emitError(socket, ErrorCodes.ROOM_FULL, 'This room is full.');
      return;
    }

    const isCreatorAdmin = userId === dbRoom.created_by;
    const existing = room.participants.get(userId);
    if (!existing) {
      void recordRoomHistoryJoin(userId, dbRoom.id);
    }
    const participant: Participant = {
      userId,
      username: dbUser.username,
      avatarUrl: dbUser.avatar_url,
      role: isCreatorAdmin || room.adminId === userId ? 'admin' : existing?.role ?? 'viewer',
      playbackControl:
        isCreatorAdmin || room.adminId === userId
          ? true
          : existing?.playbackControl ?? false,
      queueControl:
        isCreatorAdmin || room.adminId === userId
          ? true
          : existing?.queueControl ?? false,
      muted: existing?.muted ?? false,
      mutedByAdmin: existing?.mutedByAdmin ?? false,
      socketId: socket.id,
      joinedAt: existing?.joinedAt ?? Date.now(),
    };

    // If creator reconnects and room has no admin match, restore them as admin
    if (isCreatorAdmin) {
      participant.role = 'admin';
      participant.playbackControl = true;
      participant.queueControl = true;
      room.adminId = userId;
    }

    room.participants.set(userId, participant);
    void socket.join(roomUid);
    setRoomUid(socket, roomUid);
    removePendingRequest(roomUid, userId);

    socket.emit('room_state', toPublicRoomState(room));
    socket.to(roomUid).emit('user_joined', { user: toPublicParticipant(participant) });
    broadcastPublicRoomCount(io, room);
    void getIceConfig()
      .then((iceConfig) => {
        socket.emit('rtc_ice_config', iceConfig);
      })
      .catch(() => {
        socket.emit('rtc_ice_config', STUN_ONLY_ICE_CONFIG);
      });
  });

  socket.on('leave_room', () => {
    removeParticipant(io, socket);
  });

  socket.on('disconnect', () => {
    removeParticipant(io, socket);
  });

  socket.on('get_public_room_counts', () => {
    socket.emit('public_room_counts', { rooms: getPublicRoomCounts() });
  });

  socket.on('request_access', async (payload: { roomUid: string }) => {
    const userId = getUserId(socket);
    const roomUid = payload?.roomUid?.trim();
    if (!roomUid) {
      emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
      return;
    }

    const rateKey = `request:${userId}:${roomUid}`;
    if (!checkRateLimit(rateKey, JOIN_RATE_LIMIT, JOIN_RATE_WINDOW_MS)) {
      emitError(socket, ErrorCodes.RATE_LIMITED, 'Too many access requests. Try again later.');
      return;
    }

    const dbRoom = await fetchDbRoom(roomUid);
    if (!dbRoom) {
      emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
      return;
    }
    if (dbRoom.status === 'closed') {
      emitError(socket, ErrorCodes.ROOM_CLOSED, 'This room is closed.');
      return;
    }
    if (dbRoom.visibility === 'public') {
      emitError(socket, ErrorCodes.FORBIDDEN, 'Public rooms do not require access requests.');
      return;
    }
    if (await isBanned(dbRoom.id, userId)) {
      emitError(socket, ErrorCodes.BANNED, 'You are banned from this room.');
      return;
    }

    const room = getRoom(roomUid);
    if (room && room.participants.size >= room.maxParticipants) {
      emitError(socket, ErrorCodes.ROOM_FULL, 'This room is full.');
      return;
    }
    if (room?.participants.has(userId)) {
      emitError(socket, ErrorCodes.FORBIDDEN, 'You are already in this room.');
      return;
    }

    const dbUser = await fetchDbUser(userId);
    addPendingRequest(roomUid, userId);

    // Notify current in-memory admin if room is live; otherwise notify creator if connected
    const adminId = room?.adminId ?? dbRoom.created_by;
    const adminSocketId =
      room?.participants.get(adminId)?.socketId ?? getSocketIdForUser(adminId);

    if (adminSocketId) {
      io.to(adminSocketId).emit('access_requested', {
        userId,
        username: dbUser?.username,
        avatarUrl: dbUser?.avatar_url ?? null,
        roomUid,
      });
    }
  });

  socket.on(
    'invite_to_room',
    async (payload: { roomUid: string; targetUserId: string }) => {
      const roomUid = payload?.roomUid?.trim();
      const targetUserId = payload?.targetUserId;
      if (!roomUid || !targetUserId) return;

      const inviterId = getUserId(socket);
      if (targetUserId === inviterId) return;

      const room = getRoom(roomUid);
      let dbRoom: DbRoom | null = null;

      if (room) {
        if (!requireAdmin(socket, room)) return;
        if (room.participants.has(targetUserId)) {
          emitError(socket, ErrorCodes.FORBIDDEN, 'User is already in this room.');
          return;
        }
      } else {
        dbRoom = await fetchDbRoom(roomUid);
        if (!dbRoom) {
          emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
          return;
        }
        if (dbRoom.created_by !== inviterId) {
          emitError(socket, ErrorCodes.FORBIDDEN, 'Only the room admin can invite.');
          return;
        }
        if (dbRoom.status === 'closed') {
          emitError(socket, ErrorCodes.ROOM_CLOSED, 'This room is closed.');
          return;
        }
      }

      if (!dbRoom) {
        dbRoom = await fetchDbRoom(roomUid);
      }
      if (!dbRoom) {
        emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
        return;
      }

      if (await isBanned(dbRoom.id, targetUserId)) {
        emitError(socket, ErrorCodes.BANNED, 'That user is banned from this room.');
        return;
      }

      const { data: friendships } = await supabase
        .from('friendships')
        .select('id, requester_id, recipient_id, status')
        .eq('status', 'accepted')
        .or(`requester_id.eq.${inviterId},recipient_id.eq.${inviterId}`);

      const friendship = (friendships ?? []).find(
        (row) =>
          (row.requester_id === inviterId && row.recipient_id === targetUserId) ||
          (row.requester_id === targetUserId && row.recipient_id === inviterId)
      );

      if (!friendship) {
        emitError(socket, ErrorCodes.FORBIDDEN, 'You can only invite friends.');
        return;
      }

      addPendingApproval(roomUid, targetUserId);

      const inviterParticipant = room?.participants.get(inviterId);
      const inviterProfile = inviterParticipant
        ? null
        : await fetchDbUser(inviterId);

      void notifyUser(targetUserId, 'room_invite', {
        roomUid,
        roomName: room?.name ?? dbRoom.name,
        fromUserId: inviterId,
        fromUsername: inviterParticipant?.username ?? inviterProfile?.username,
      });

      const targetSocketId = getSocketIdForUser(targetUserId);
      if (targetSocketId) {
        io.to(targetSocketId).emit('room_invited', {
          roomUid,
          roomName: room?.name ?? dbRoom.name,
          fromUserId: inviterId,
          fromUsername:
            inviterParticipant?.username ?? inviterProfile?.username,
          fromAvatarUrl:
            inviterParticipant?.avatarUrl ?? inviterProfile?.avatar_url ?? null,
        });
      }
    }
  );

  socket.on(
    'approve_access',
    async (payload: { roomUid: string; targetUserId: string }) => {
      const roomUid = payload?.roomUid?.trim();
      const targetUserId = payload?.targetUserId;
      if (!roomUid || !targetUserId) return;

      const room = getRoom(roomUid);
      if (room) {
        if (!requireAdmin(socket, room)) return;
        if (room.visibility === 'public') {
          emitError(socket, ErrorCodes.FORBIDDEN, 'Public rooms do not require access approval.');
          return;
        }
      } else {
        const dbRoom = await fetchDbRoom(roomUid);
        if (!dbRoom) {
          emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
          return;
        }
        if (dbRoom.created_by !== getUserId(socket)) {
          emitError(socket, ErrorCodes.FORBIDDEN, 'Only the room admin can perform this action.');
          return;
        }
        if (dbRoom.visibility === 'public') {
          emitError(socket, ErrorCodes.FORBIDDEN, 'Public rooms do not require access approval.');
          return;
        }
      }

      removePendingRequest(roomUid, targetUserId);
      addPendingApproval(roomUid, targetUserId);

      void notifyUser(targetUserId, 'access_approved', { roomUid });

      const targetSocketId = getSocketIdForUser(targetUserId);
      if (targetSocketId) {
        io.to(targetSocketId).emit('access_approved', { roomUid });
      }
    }
  );

  socket.on(
    'deny_access',
    async (payload: { roomUid: string; targetUserId: string }) => {
      const roomUid = payload?.roomUid?.trim();
      const targetUserId = payload?.targetUserId;
      if (!roomUid || !targetUserId) return;

      const room = getRoom(roomUid);
      if (room) {
        if (!requireAdmin(socket, room)) return;
        if (room.visibility === 'public') {
          emitError(socket, ErrorCodes.FORBIDDEN, 'Public rooms do not require access approval.');
          return;
        }
      } else {
        const dbRoom = await fetchDbRoom(roomUid);
        if (!dbRoom) {
          emitError(socket, ErrorCodes.NOT_FOUND, 'Room not found.');
          return;
        }
        if (dbRoom.created_by !== getUserId(socket)) {
          emitError(socket, ErrorCodes.FORBIDDEN, 'Only the room admin can perform this action.');
          return;
        }
        if (dbRoom.visibility === 'public') {
          emitError(socket, ErrorCodes.FORBIDDEN, 'Public rooms do not require access approval.');
          return;
        }
      }

      removePendingRequest(roomUid, targetUserId);

      void notifyUser(targetUserId, 'access_denied', { roomUid });

      const targetSocketId = getSocketIdForUser(targetUserId);
      if (targetSocketId) {
        io.to(targetSocketId).emit('access_denied', { roomUid });
      }
    }
  );

  socket.on(
    'playback_control',
    (payload: { action: 'play' | 'pause' | 'seek'; positionMs: number }) => {
      const roomUid = getRoomUid(socket);
      if (!roomUid) return;
      const room = getRoom(roomUid);
      if (!room) return;

      const participant = room.participants.get(getUserId(socket));
      if (
        !participant ||
        (participant.role !== 'admin' && !participant.playbackControl)
      ) {
        emitError(socket, ErrorCodes.FORBIDDEN, 'You do not have playback control.');
        return;
      }

      const now = Date.now();
      const nextStatus =
        payload.action === 'play'
          ? 'playing'
          : payload.action === 'pause'
            ? 'paused'
            : room.playback.status;

      room.playback = {
        status: nextStatus,
        positionMs: Math.max(0, payload.positionMs ?? 0),
        serverTime: now,
      };

      io.to(roomUid).emit('playback_sync', {
        status: room.playback.status,
        positionMs: room.playback.positionMs,
        serverTime: room.playback.serverTime,
      });
    }
  );

  socket.on('sync_ping', (_payload: { clientPositionMs: number }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    if (!room.participants.get(getUserId(socket))) return;

    const rateKey = `sync:${getUserId(socket)}:${roomUid}`;
    if (!checkRateLimit(rateKey, SYNC_PING_RATE_LIMIT, SYNC_PING_RATE_WINDOW_MS)) {
      return;
    }

    const now = Date.now();
    const positionMs = computePlaybackPosition(room.playback, now);
    if (room.playback.status === 'playing') {
      room.playback = {
        status: 'playing',
        positionMs,
        serverTime: now,
      };
    }

    emitPlaybackSync(io, room, { toSocket: socket });
  });

  socket.on(
    'grant_playback_control',
    (payload: { targetUserId: string; granted: boolean }) => {
      const roomUid = getRoomUid(socket);
      if (!roomUid) return;
      const room = getRoom(roomUid);
      if (!room) return;
      if (!requireAdmin(socket, room)) return;

      const target = room.participants.get(payload.targetUserId);
      if (!target) return;
      if (target.role === 'admin') return;

      target.playbackControl = Boolean(payload.granted);
      io.to(roomUid).emit('playback_control_granted', {
        userId: target.userId,
        granted: target.playbackControl,
      });
    }
  );

  socket.on(
    'grant_queue_control',
    (payload: { targetUserId: string; granted: boolean }) => {
      const roomUid = getRoomUid(socket);
      if (!roomUid) return;
      const room = getRoom(roomUid);
      if (!room) return;
      if (!requireAdmin(socket, room)) return;

      const target = room.participants.get(payload.targetUserId);
      if (!target) return;
      if (target.role === 'admin') return;

      target.queueControl = Boolean(payload.granted);
      io.to(roomUid).emit('queue_control_granted', {
        userId: target.userId,
        granted: target.queueControl,
      });
    }
  );

  socket.on('queue_add', (payload: { url?: string }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    if (!requireQueueMutator(socket, room)) return;

    const url = (payload?.url ?? '').trim();
    if (!url || !isValidHttpUrl(url)) {
      emitError(socket, ErrorCodes.FORBIDDEN, 'Enter a valid http(s) URL.');
      return;
    }
    if (room.queue.length >= QUEUE_MAX_ITEMS) {
      emitError(socket, ErrorCodes.FORBIDDEN, 'Queue is full.');
      return;
    }

    room.queue.push({ id: newQueueItemId(), url });
    emitQueueState(io, room);
  });

  socket.on('queue_remove', (payload: { itemId?: string }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    if (!requireQueueMutator(socket, room)) return;

    const itemId = payload?.itemId;
    if (!itemId) return;
    const nextQueue = room.queue.filter((item) => item.id !== itemId);
    if (nextQueue.length === room.queue.length) return;
    room.queue = nextQueue;
    emitQueueState(io, room);
  });

  socket.on('queue_reorder', (payload: { itemIds?: string[] }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    if (!requireQueueMutator(socket, room)) return;

    const itemIds = payload?.itemIds;
    if (!Array.isArray(itemIds) || itemIds.length !== room.queue.length) return;

    const byId = new Map(room.queue.map((item) => [item.id, item]));
    const reordered: QueueItem[] = [];
    for (const id of itemIds) {
      const item = byId.get(id);
      if (!item) return;
      reordered.push(item);
      byId.delete(id);
    }
    if (byId.size !== 0) return;

    room.queue = reordered;
    emitQueueState(io, room);
  });

  socket.on('video_ended', () => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    if (!room.participants.get(getUserId(socket))) return;
    advanceQueue(io, room);
  });

  socket.on(
    'mute_user',
    (payload: { targetUserId: string; muted: boolean }) => {
      const roomUid = getRoomUid(socket);
      if (!roomUid) return;
      const room = getRoom(roomUid);
      if (!room) return;
      if (!requireAdmin(socket, room)) return;

      const target = room.participants.get(payload.targetUserId);
      if (!target) return;

      target.muted = Boolean(payload.muted);
      target.mutedByAdmin = Boolean(payload.muted);
      io.to(roomUid).emit('user_muted', {
        userId: target.userId,
        muted: target.muted,
        byAdmin: true,
      });
    }
  );

  socket.on('self_mute', (payload: { muted: boolean }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;

    const participant = room.participants.get(getUserId(socket));
    if (!participant) return;
    if (participant.mutedByAdmin && !payload.muted) {
      // Admin mute sticks until admin unmutes
      emitError(socket, ErrorCodes.FORBIDDEN, 'You were muted by the admin.');
      return;
    }

    participant.muted = Boolean(payload.muted);
    io.to(roomUid).emit('user_muted', {
      userId: participant.userId,
      muted: participant.muted,
      byAdmin: false,
    });
  });

  socket.on('kick_user', async (payload: { targetUserId: string }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    if (!requireAdmin(socket, room)) return;

    if (payload.targetUserId === getUserId(socket)) return;
    await forceRemoveUser(io, room, payload.targetUserId, 'kicked');
  });

  socket.on('ban_user', async (payload: { targetUserId: string }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    if (!requireAdmin(socket, room)) return;

    if (payload.targetUserId === getUserId(socket)) return;

    await supabase.from('room_bans').upsert(
      {
        room_id: room.dbRoomId,
        user_id: payload.targetUserId,
      },
      { onConflict: 'room_id,user_id' }
    );

    await forceRemoveUser(io, room, payload.targetUserId, 'banned');
  });

  socket.on('transfer_admin', (payload: { targetUserId: string }) => {
    const roomUid = getRoomUid(socket);
    if (!roomUid) return;
    const room = getRoom(roomUid);
    if (!room) return;
    const admin = requireAdmin(socket, room);
    if (!admin) return;

    const target = room.participants.get(payload.targetUserId);
    if (!target) return;

    admin.role = 'viewer';
    admin.playbackControl = false;
    admin.queueControl = false;

    target.role = 'admin';
    target.playbackControl = true;
    target.queueControl = true;
    room.adminId = target.userId;

    io.to(roomUid).emit('admin_changed', { newAdminId: target.userId });
  });
}
