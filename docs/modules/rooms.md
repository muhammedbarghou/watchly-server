# Module: rooms

**Files:**

| File | Role |
|---|---|
| `roomHandlers.ts` | All room Socket.io events + heartbeat |
| `roomState.ts` | In-memory rooms + pending request/approval sets |
| `socketRegistry.ts` | `userId → socket.id` for out-of-room targeting |
| `types.ts` | `RoomState`, public DTOs, error codes, playback math |

## Purpose

Own live watch-party state: who is in the room, who is admin, playback clock, in-memory video queue, mute flags, and access (password / invite / approve). Persist only durable side effects to Supabase (close room, bans).

## In-memory model (`roomState.ts`)

- `rooms: Map<roomUid, RoomState>`
- `pendingApprovals`: one-shot skip-password after invite/approve
- `pendingRequests`: open access requests (cleared on join/deny)

`deleteRoom` clears the room and both pending maps for that uid.

`findRoomBySocketId` scans participants (used when `socket.data.roomUid` is missing).

## Core types (`types.ts`)

- **`RoomState`** — full server state including `dbRoomId`, `createdBy`, `participants` Map, `playback`, upcoming `queue`, `lastQueueAdvanceAt`
- **`Participant`** — role, mute flags, `playbackControl`, `queueControl`, `socketId`, `joinedAt`
- **`QueueItem`** — `{ id, url }` upcoming videos (current source is `videoUrl`)
- **`toPublicRoomState` / `toPublicParticipant`** — what clients receive
- **`computePlaybackPosition`** — advances position while `playing`
- **`ErrorCodes`** — stable string codes on `error` events

## Handler responsibilities (`roomHandlers.ts`)

Registered via `registerRoomHandlers(io, socket)` on each connection. Starts a **single** process-wide 5s playback heartbeat on first registration.

### Helpers worth knowing

| Helper | Behavior |
|---|---|
| `requireAdmin` | Emits `FORBIDDEN` if not admin |
| `requireQueueMutator` | Admin or `queueControl` |
| `advanceQueue` | Shift next item, reset playback, broadcast `queue_state` + `playback_sync` |
| `promoteFallbackAdmin` | Longest-present participant → admin |
| `fetchDbRoom` / `fetchDbUser` / `isBanned` | Supabase reads |
| `closeDbRoom` | Sets `rooms.status = 'closed'` if currently `active` |
| `dissolveRoom` | Kick remaining sockets with `ROOM_CLOSED`, delete memory |
| `removeParticipant` | Leave/disconnect/creator/admin fallback logic |
| `forceRemoveUser` | Kick/ban path |

### Event groups

1. **Join/leave** — `join_room`, `leave_room`, `disconnect`
2. **Access** — `request_access`, `invite_to_room`, `approve_access`, `deny_access`
3. **Playback** — `playback_control`, `sync_ping` (immediate per-socket `playback_sync`), `grant_playback_control`
4. **Queue** — `queue_add`, `queue_remove`, `queue_reorder`, `video_ended`, `grant_queue_control`
5. **Moderation** — `mute_user`, `self_mute`, `kick_user`, `ban_user`, `transfer_admin`

Full payloads and emits: [../protocol.md](../protocol.md).

## Join path (important details)

- Rate-limited (`JOIN_RATE_LIMIT` / `JOIN_RATE_WINDOW_MS` in `util/rateLimit.ts`)
- Private rooms: bcrypt password **or** `consumePendingApproval`
- Switching rooms: leave previous first
- First join creates memory state; creator always gets admin on join/reconnect
- Rejoin of same user updates `socketId`, preserves mute/role where applicable

## Leave path (important details)

| Case | Result |
|---|---|
| Room empty | Memory deleted + DB closed |
| Creator leaves with others | DB closed + dissolve |
| Admin leaves (not creator) | Fallback admin + `admin_changed` |
| Normal leave | `user_left` |

Stale sockets (reconnect replaced `socketId`) are ignored so an old disconnect doesn’t remove the new connection.

## What not to put here

- Chat message formatting or emoji reactions (see `chat/`)
- WebRTC SDP handling beyond admin/membership (see `rtc/` — rooms only supply membership)
- Creating rooms in Postgres (frontend / other API owns room creation; this module only reads and closes)
- Persisting the live queue or current `videoUrl` — both die with in-memory room state

## Postgres tables touched

- `rooms` — select on join/invite; update `status` on close
- `users` — username/avatar for participants and access notifications
- `room_bans` — select on join; upsert on ban
- `friendships` — accepted rows gate `invite_to_room`
