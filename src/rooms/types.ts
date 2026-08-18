export type Role = 'admin' | 'moderator' | 'viewer';

export type PlaybackStatus = 'playing' | 'paused';

export type RoomVisibility = 'private' | 'friends' | 'public';

export interface Participant {
  userId: string;
  username: string;
  avatarUrl: string | null;
  role: Role;
  playbackControl: boolean;
  queueControl: boolean;
  muted: boolean;
  mutedByAdmin: boolean;
  socketId: string;
  joinedAt: number;
}

export interface QueueItem {
  id: string;
  url: string;
}

export interface PlaybackState {
  status: PlaybackStatus;
  positionMs: number;
  serverTime: number;
}

export interface RoomState {
  roomUid: string;
  dbRoomId: string;
  name: string | null;
  createdBy: string;
  adminId: string;
  videoUrl: string;
  maxParticipants: number;
  isPrivate: boolean;
  visibility: RoomVisibility;
  playback: PlaybackState;
  participants: Map<string, Participant>;
  /** Upcoming videos only — current source is `videoUrl`. */
  queue: QueueItem[];
  /** Used to debounce `video_ended` from every client. */
  lastQueueAdvanceAt: number;
}

/** Frontend-facing participant shape */
export interface PublicParticipant {
  id: string;
  username: string;
  avatarUrl: string | null;
  role: Role;
  muted: boolean;
  mutedByAdmin: boolean;
  hasPlaybackControl: boolean;
  hasQueueControl: boolean;
}

export interface PublicRoomState {
  roomUid: string;
  name: string | null;
  videoUrl: string;
  adminId: string;
  participants: PublicParticipant[];
  playbackState: PlaybackState;
  queue: QueueItem[];
}

export interface RoomError {
  code: string;
  message: string;
}

export const ErrorCodes = {
  NOT_FOUND: 'NOT_FOUND',
  BAD_PASSWORD: 'BAD_PASSWORD',
  FORBIDDEN: 'FORBIDDEN',
  BANNED: 'BANNED',
  ROOM_FULL: 'ROOM_FULL',
  ROOM_CLOSED: 'ROOM_CLOSED',
  RATE_LIMITED: 'RATE_LIMITED',
} as const;

export function toPublicParticipant(p: Participant): PublicParticipant {
  return {
    id: p.userId,
    username: p.username,
    avatarUrl: p.avatarUrl,
    role: p.role,
    muted: p.muted,
    mutedByAdmin: p.mutedByAdmin,
    hasPlaybackControl: p.playbackControl || p.role === 'admin',
    hasQueueControl: p.queueControl || p.role === 'admin',
  };
}

export function toPublicRoomState(room: RoomState): PublicRoomState {
  return {
    roomUid: room.roomUid,
    name: room.name,
    videoUrl: room.videoUrl,
    adminId: room.adminId,
    participants: [...room.participants.values()].map(toPublicParticipant),
    playbackState: { ...room.playback },
    queue: room.queue.map((item) => ({ ...item })),
  };
}

export function computePlaybackPosition(playback: PlaybackState, now = Date.now()): number {
  if (playback.status !== 'playing') {
    return playback.positionMs;
  }
  return playback.positionMs + (now - playback.serverTime);
}
