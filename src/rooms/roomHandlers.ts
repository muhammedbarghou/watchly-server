import { Server, Socket } from 'socket.io';
import bcrypt from 'bcryptjs';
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
  getRoom,
  hasPendingApproval,
  removePendingRequest,
  setRoom,
} from './roomState';
import {
  computePlaybackPosition,
  ErrorCodes,
  Participant,
  RoomError,
  RoomState,
  toPublicParticipant,
  toPublicRoomState,
} from './types';
import { getIceConfig, STUN_ONLY_ICE_CONFIG } from '../rtc/iceConfig';
import {
  checkRateLimit,
  JOIN_RATE_LIMIT,
  JOIN_RATE_WINDOW_MS,
} from '../util/rateLimit';

type DbRoom = {
  id: string;
  uid: string;
  name: string | null;
  created_by: string;
  video_url: string;
  password_hash: string | null;
  is_private: boolean;
  status: string;
  max_participants: number;
};

type DbUser = {
  id: string;
  username: string;
  avatar_url: string | null;
};

let heartbeatStarted = false;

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

function promoteFallbackAdmin(room: RoomState): Participant | null {
  const remaining = [...room.participants.values()];
  if (remaining.length === 0) return null;
  const longestPresent = remaining.sort((a, b) => a.joinedAt - b.joinedAt)[0];
  longestPresent.role = 'admin';
  longestPresent.playbackControl = true;
  room.adminId = longestPresent.userId;
  return longestPresent;
}

async function fetchDbRoom(roomUid: string): Promise<DbRoom | null> {
  const { data, error } = await supabase
    .from('rooms')
    .select(
      'id, uid, name, created_by, video_url, password_hash, is_private, status, max_participants'
    )
    .eq('uid', roomUid)
    .maybeSingle();

  if (error || !data) return null;
  return data as DbRoom;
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
    const targetSocket = io.sockets.sockets.get(participant.socketId);
    if (targetSocket) {
      emitError(targetSocket, ErrorCodes.ROOM_CLOSED, 'This room is closed.');
      setRoomUid(targetSocket, undefined);
      void targetSocket.leave(room.roomUid);
    }
  }
  deleteRoom(room.roomUid);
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
  }, 5_000);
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

  const wasAdmin = room.adminId === userId;
  const wasCreator = room.createdBy === userId;
  room.participants.delete(userId);
  void socket.leave(roomUid);
  setRoomUid(socket, undefined);

  if (room.participants.size === 0) {
    deleteRoom(roomUid);
    void closeDbRoom(roomUid);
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
}

async function forceRemoveUser(
  io: Server,
  room: RoomState,
  targetUserId: string,
  reason: 'kicked' | 'banned'
): Promise<void> {
  const target = room.participants.get(targetUserId);
  if (!target) return;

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
    deleteRoom(room.roomUid);
  }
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

    if (dbRoom.is_private && !alreadyInRoom) {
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
        playback: {
          status: 'paused',
          positionMs: 0,
          serverTime: Date.now(),
        },
        participants: new Map(),
      };
      setRoom(roomUid, room);
    }

    if (!alreadyInRoom && room.participants.size >= room.maxParticipants) {
      emitError(socket, ErrorCodes.ROOM_FULL, 'This room is full.');
      return;
    }

    const isCreatorAdmin = userId === dbRoom.created_by;
    const existing = room.participants.get(userId);
    const participant: Participant = {
      userId,
      username: dbUser.username,
      avatarUrl: dbUser.avatar_url,
      role: isCreatorAdmin || room.adminId === userId ? 'admin' : existing?.role ?? 'viewer',
      playbackControl:
        isCreatorAdmin || room.adminId === userId
          ? true
          : existing?.playbackControl ?? false,
      muted: existing?.muted ?? false,
      mutedByAdmin: existing?.mutedByAdmin ?? false,
      socketId: socket.id,
      joinedAt: existing?.joinedAt ?? Date.now(),
    };

    // If creator reconnects and room has no admin match, restore them as admin
    if (isCreatorAdmin) {
      participant.role = 'admin';
      participant.playbackControl = true;
      room.adminId = userId;
    }

    room.participants.set(userId, participant);
    void socket.join(roomUid);
    setRoomUid(socket, roomUid);
    removePendingRequest(roomUid, userId);

    socket.emit('room_state', toPublicRoomState(room));
    socket.to(roomUid).emit('user_joined', { user: toPublicParticipant(participant) });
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
      }

      removePendingRequest(roomUid, targetUserId);
      addPendingApproval(roomUid, targetUserId);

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
      }

      removePendingRequest(roomUid, targetUserId);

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
    // v1: no-op — clients reconcile via playback_sync heartbeats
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
    // Keep previous admin's playbackControl as-is unless we clear it — clear for clarity
    admin.playbackControl = false;

    target.role = 'admin';
    target.playbackControl = true;
    room.adminId = target.userId;

    io.to(roomUid).emit('admin_changed', { newAdminId: target.userId });
  });
}
