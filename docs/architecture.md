# Architecture

## Role of this server

Watchly’s frontend (Next.js) handles auth UI and room *creation* against Supabase. Once users watch together, they connect here over Socket.io. This process:

1. Authenticates every socket with a Supabase JWT
2. Loads durable room config from Postgres (URL, password hash, capacity, status)
3. Owns **live** state in memory: who’s in the room, who’s admin, playback clock, mute flags
4. Broadcasts authoritative updates; clients render what the server emits
5. Relays WebRTC signaling for mesh voice (no SFU in v1)

Hiding a button on the client is not access control. Admin actions are re-checked against the in-memory room’s `adminId` / participant roles on every event.

## High-level flow

```mermaid
sequenceDiagram
  participant Client
  participant Server as Socket.io server
  participant SB as Supabase Auth + Postgres

  Client->>Server: connect (auth.token = JWT)
  Server->>SB: auth.getUser(token)
  SB-->>Server: user id
  Server-->>Client: connected

  Client->>Server: join_room { roomUid, password? }
  Server->>SB: rooms + users + room_bans
  Server->>Server: create/update RoomState in memory
  Server-->>Client: room_state
  Server-->>Client: user_joined (others)

  Client->>Server: playback_control / chat_message / rtc_*
  Server-->>Client: playback_sync / chat_message / rtc_* (targeted)
```

## Bootstrap (`src/index.ts`)

1. Express app with CORS (`CORS_ORIGIN`) and `GET /health`
2. HTTP server wraps Express; Socket.io attaches to it
3. Global middleware: `io.use(verifySocket)` — no anonymous sockets
4. On `connection`, register room, chat, and RTC handlers on that socket
5. Listen on `PORT` (default `4000`)

There is no REST API for rooms or chat beyond health. The product API is the Socket.io protocol ([protocol.md](./protocol.md)).

## Authority split: memory vs Postgres

| Lives in server memory | Lives in Supabase Postgres |
|---|---|
| Participant list & roles | `users`, `rooms` config |
| Playback status / position / `serverTime` | Room `status` (`active` / `closed`) |
| Ephemeral chat (never stored) | `password_hash`, `video_url`, `max_participants` |
| Pending join requests / one-shot approvals | `friendships` (invite gate) |
| userId → socket.id registry | `room_bans` |

**Implications:**

- A process restart wipes live rooms, chat, and playback clocks. Acceptable for v1.
- Closing a room (empty room or creator leave) also updates Postgres `rooms.status = 'closed'` so friend feeds stop showing it as live.
- Bans are durable: join always checks `room_bans` even after restart.

## Socket identity

After auth middleware succeeds:

```ts
socket.data.userId   // Supabase auth user id
socket.data.roomUid  // set after successful join_room; cleared on leave
```

`socketRegistry` maps `userId → socket.id` so the server can push invites / access decisions to users who are connected but not yet in a room.

Socket.io rooms use the Watchly room `uid` as the room name (`socket.join(roomUid)`). Broadcasts use `io.to(roomUid)`.

## Room lifecycle (summary)

1. **First join** for a `uid` that exists in DB and is not closed → create in-memory `RoomState` (paused at 0, admin = `created_by`).
2. **Private rooms** require password *or* a consumed one-shot pending approval (invite / approve_access).
3. **Capacity** checked against `maxParticipants` before adding.
4. **Leave / disconnect** removes the participant. Empty room → delete memory + close in DB. Creator leave → close DB + dissolve everyone. Non-creator admin leave → promote longest-present participant.
5. **Kick** removes from memory; **ban** upserts `room_bans` then removes.

Details and events: [modules/rooms.md](./modules/rooms.md), [protocol.md](./protocol.md).

## Playback sync model

Authoritative clock:

- `playback.status`: `'playing' | 'paused'`
- `playback.positionMs`: position at `serverTime`
- While playing, effective position ≈ `positionMs + (now - serverTime)` (`computePlaybackPosition`)

On play/pause/seek (admin or granted playback control), server updates state and emits `playback_sync` to the room.

Every **5s**, a process-wide heartbeat recomputes positions for non-empty rooms and re-emits `playback_sync`. Clients that are buffering or drifted >~1.5s emit `sync_ping`; the server replies with an immediate `playback_sync` to that socket only.

The in-memory **video queue** (`RoomState.queue`) holds upcoming URLs. `video_ended` (or admin Next) advances it server-side and broadcasts `queue_state` plus `playback_sync` with the new `videoUrl`. Queue is not persisted.

## Moderation & admin

- `requireAdmin` checks in-memory `participant.role === 'admin'`.
- For invite / approve / deny when the room is not yet live in memory, the DB `created_by` acts as admin.
- Admin mute sets `muted` + `mutedByAdmin`; self-unmute is rejected until admin clears it.
- Voice mute state is broadcast as `user_muted`; actual mic control is client-side using that signal.

## Chat & voice

- Chat: broadcast-only, capped at 2000 chars, never written to Postgres ([modules/chat.md](./modules/chat.md)).
- Reactions: allowlisted emoji relay (`send_reaction` → `reaction_received`), rate-limited 1/500ms, overlay-only.
- Voice: mesh WebRTC; this server relays `rtc_offer` / `rtc_answer` / `rtc_ice_candidate` and, after join, mints `rtc_ice_config` (Twilio NTS or STUN-only fallback). Media never transits this process ([modules/rtc.md](./modules/rtc.md)).

## Security notes

- Service-role Supabase key is used server-side only (`supabase.ts`); never expose it to the client.
- Join and access-request paths share a sliding-window rate limit (10 / 60s per user+room).
- Passwords: bcrypt compare against `rooms.password_hash`; plaintext never stored here.
- Admin-only and playback-control gates are enforced on the server for every relevant event.
