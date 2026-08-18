import { RoomState } from './types';

const rooms = new Map<string, RoomState>();

/** roomUid → userIds approved to join without password (one-shot) */
const pendingApprovals = new Map<string, Set<string>>();

/** roomUid → userIds with an open access request */
const pendingRequests = new Map<string, Set<string>>();

export function getRoom(roomUid: string): RoomState | undefined {
  return rooms.get(roomUid);
}

export function setRoom(roomUid: string, state: RoomState): void {
  rooms.set(roomUid, state);
}

export function deleteRoom(roomUid: string): void {
  rooms.delete(roomUid);
  pendingApprovals.delete(roomUid);
  pendingRequests.delete(roomUid);
}

export function findRoomBySocketId(socketId: string): RoomState | undefined {
  for (const room of rooms.values()) {
    for (const p of room.participants.values()) {
      if (p.socketId === socketId) return room;
    }
  }
  return undefined;
}

export function getAllRooms(): IterableIterator<RoomState> {
  return rooms.values();
}

export type PublicRoomCount = {
  roomUid: string;
  participantCount: number;
};

export function getPublicRoomCounts(): PublicRoomCount[] {
  const result: PublicRoomCount[] = [];
  for (const room of rooms.values()) {
    if (room.visibility === 'public') {
      result.push({
        roomUid: room.roomUid,
        participantCount: room.participants.size,
      });
    }
  }
  return result;
}

export function addPendingRequest(roomUid: string, userId: string): void {
  let set = pendingRequests.get(roomUid);
  if (!set) {
    set = new Set();
    pendingRequests.set(roomUid, set);
  }
  set.add(userId);
}

export function removePendingRequest(roomUid: string, userId: string): void {
  pendingRequests.get(roomUid)?.delete(userId);
}

export function hasPendingRequest(roomUid: string, userId: string): boolean {
  return pendingRequests.get(roomUid)?.has(userId) ?? false;
}

export function addPendingApproval(roomUid: string, userId: string): void {
  let set = pendingApprovals.get(roomUid);
  if (!set) {
    set = new Set();
    pendingApprovals.set(roomUid, set);
  }
  set.add(userId);
}

export function consumePendingApproval(roomUid: string, userId: string): boolean {
  const set = pendingApprovals.get(roomUid);
  if (!set?.has(userId)) return false;
  set.delete(userId);
  return true;
}

export function hasPendingApproval(roomUid: string, userId: string): boolean {
  return pendingApprovals.get(roomUid)?.has(userId) ?? false;
}
