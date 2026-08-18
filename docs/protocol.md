# Socket.io protocol

Client API for the Watchly realtime server. Connect with Socket.io to the server origin; authenticate via handshake auth (not query string).

## Connection

```ts
io(SERVER_URL, {
  auth: { token: supabaseAccessToken }, // required JWT
});
```

| Rule | Detail |
|---|---|
| Auth | `handshake.auth.token` verified with `supabase.auth.getUser` |
| Failure | Connection rejected (`Missing auth token` / `Invalid or expired token`) |
| HTTP | Only `GET /health` besides the Socket.io endpoint |

After connect, the socket has `userId` set server-side. Emit room events only after a successful `join_room` unless noted (e.g. `request_access`, `invite_to_room`, `get_public_room_counts` before join).

---

## Shared shapes

### Error (`error` event)

```ts
{ code: string; message: string }
```

| Code | Meaning |
|---|---|
| `NOT_FOUND` | Room (or related resource) missing |
| `BAD_PASSWORD` | Private room password missing/wrong |
| `FORBIDDEN` | Not allowed (not admin, not friend, profile missing, etc.) |
| `BANNED` | User is in `room_bans` for that room |
| `ROOM_FULL` | At `max_participants` |
| `ROOM_CLOSED` | Room status is closed / dissolved |
| `RATE_LIMITED` | Too many join/request attempts. In-room reaction/sync floods are silent-dropped instead. |

### Public participant

```ts
{
  id: string;
  username: string;
  avatarUrl: string | null;
  role: 'admin' | 'moderator' | 'viewer';
  muted: boolean;
  mutedByAdmin: boolean;
  hasPlaybackControl: boolean; // true if playbackControl or role === 'admin'
  hasQueueControl: boolean;    // true if queueControl or role === 'admin'
}
```

### Public room state (`room_state`)

```ts
{
  roomUid: string;
  name: string | null;
  videoUrl: string;
  adminId: string;
  participants: PublicParticipant[];
  playbackState: {
    status: 'playing' | 'paused';
    positionMs: number;
    serverTime: number; // epoch ms when positionMs was anchored
  };
  queue: Array<{ id: string; url: string }>; // upcoming only; empty on first join
}
```

### Playback sync payload

```ts
{
  status: 'playing' | 'paused';
  positionMs: number;
  serverTime: number;
  videoUrl?: string; // present when the current video changes (queue advance)
}
```

While `playing`, clients estimate current position as  
`positionMs + (Date.now() - serverTime)` (same idea as server `computePlaybackPosition`).

---

## Event index

### Client → server

| Event | In room? | Who |
|---|---|---|
| `join_room` | no | any authenticated user |
| `leave_room` | yes | self |
| `request_access` | no | any authenticated user |
| `invite_to_room` | optional | admin / creator |
| `approve_access` | optional | admin / creator |
| `deny_access` | optional | admin / creator |
| `playback_control` | yes | admin or granted playback |
| `sync_ping` | yes | participant (on-demand drift/buffer) |
| `grant_playback_control` | yes | admin |
| `grant_queue_control` | yes | admin |
| `send_reaction` | yes | participant |
| `queue_add` / `queue_remove` / `queue_reorder` | yes | admin or granted queue |
| `video_ended` | yes | participant |
| `mute_user` | yes | admin |
| `self_mute` | yes | self |
| `kick_user` | yes | admin |
| `ban_user` | yes | admin |
| `transfer_admin` | yes | admin |
| `chat_message` | yes | participant |
| `rtc_offer` | yes | participant → peer |
| `rtc_answer` | yes | participant → peer |
| `rtc_ice_candidate` | yes | participant → peer |

### Server → client

| Event | Audience |
|---|---|
| `error` | requesting socket |
| `room_state` | joiner |
| `user_joined` | others in room |
| `user_left` | room |
| `access_requested` | admin/creator socket |
| `room_invited` | invitee |
| `access_approved` | requester |
| `access_denied` | requester |
| `playback_sync` | room (+ 5s heartbeat); also the pinging socket on `sync_ping` |
| `playback_control_granted` | room |
| `queue_control_granted` | room |
| `queue_state` | room |
| `reaction_received` | room |
| `user_muted` | room |
| `user_kicked` / `user_banned` | target |
| `admin_changed` | room |
| `chat_message` | room |
| `rtc_ice_config` | joiner |
| `rtc_offer` / `rtc_answer` / `rtc_ice_candidate` | target peer |

---

## Rooms & access

### `join_room` → `room_state` / `user_joined` / `error`

**Direction:** client → server  

**Payload:**

```ts
{ roomUid: string; password?: string }
```

**Behavior:**

1. Rate limit: 10 attempts / 60s per `userId` + `roomUid`
2. Load room from Postgres; reject if missing, closed, or banned
3. Public rooms skip password and approval. Other private rooms: password bcrypt-check **or** consume one-shot pending approval (invite/approve)
4. Capacity check; load user profile from `users`
5. Leave previous room if switching
6. Create in-memory room on first join (admin = creator, playback paused at 0)
7. Upsert participant; `socket.join(roomUid)`

**Emits:**

- To joiner: `room_state` (full public state)
- To joiner: `rtc_ice_config` (STUN/TURN `iceServers`; see WebRTC section)
- To others: `user_joined` `{ user: PublicParticipant }`
- To all connected clients, if the room is public: `public_room_count` `{ roomUid, participantCount }`
- On failure: `error`

Creator reconnect restores them as admin.

---

### `leave_room`

**Payload:** none  

Removes participant. See leave side effects under disconnect.

---

### `disconnect` (Socket.io built-in)

Same cleanup as `leave_room`:

| Situation | Effect |
|---|---|
| Last participant | Delete in-memory room; set DB `status = 'closed'` |
| Creator leaves (others remain) | Close DB room; dissolve others with `error` `ROOM_CLOSED` |
| Admin leaves (not creator) | Promote longest-present; emit `admin_changed` |
| Otherwise | Emit `user_left` `{ userId }` |

---

### `get_public_room_counts` → `public_room_counts`

**Direction:** client → server (authenticated; no room join required)

**Payload:** none

Returns live participant counts for in-memory public rooms.

**Emits to caller:**

```ts
{ rooms: Array<{ roomUid: string; participantCount: number }> }
```

Count updates also broadcast as `public_room_count` `{ roomUid, participantCount }` on join, leave, kick, ban, and room close (`participantCount: 0`).

---

### `request_access` → `access_requested` / `error`

**Payload:** `{ roomUid: string }`  

For users who want in without (or before) password; notifies admin. Rejected with `FORBIDDEN` for public rooms.

**Emits to admin socket:**

```ts
{
  userId: string;
  username?: string;
  avatarUrl: string | null;
  roomUid: string;
}
```

Admin is in-memory `adminId` if the room is live, else DB `created_by` if connected. Same rate limit as join.

---

### `invite_to_room` → `room_invited` / `error`

**Payload:** `{ roomUid: string; targetUserId: string }`  

**Who:** live-room admin, or DB creator if room not in memory.  

**Gates:** cannot invite self; target not already in room; target not banned; must be **accepted friends**.

Adds pending approval (target can `join_room` without password once).

**Emits to target (if connected):**

```ts
{
  roomUid: string;
  roomName: string | null;
  fromUserId: string;
  fromUsername?: string;
  fromAvatarUrl: string | null;
}
```

---

### `approve_access` → `access_approved`

**Payload:** `{ roomUid: string; targetUserId: string }`  

Admin/creator. Clears pending request, adds pending approval.

**Emits to target:** `{ roomUid: string }`

---

### `deny_access` → `access_denied`

**Payload:** `{ roomUid: string; targetUserId: string }`  

Admin/creator. Clears pending request only.

**Emits to target:** `{ roomUid: string }`

---

## Playback

### `playback_control` → `playback_sync`

**Payload:**

```ts
{ action: 'play' | 'pause' | 'seek'; positionMs: number }
```

**Who:** `role === 'admin'` or `playbackControl === true`.

Updates authoritative playback and broadcasts `playback_sync` to the room.

`seek` keeps current status (playing/paused) but sets `positionMs`.

---

### `sync_ping` → `playback_sync`

**Payload:** `{ clientPositionMs: number }`

Participant only. Rate-limited to 1 / 500ms (silent drop). Server recomputes the authoritative position and emits `playback_sync` to **that socket only** — not the whole room. The 5s heartbeat remains the baseline.

Clients should emit this when buffering or when local drift exceeds ~1.5s, not on a fixed interval.

---

### `grant_playback_control` → `playback_control_granted`

**Payload:** `{ targetUserId: string; granted: boolean }`

Admin only. No-op if target is admin.

**Emits:** `{ userId: string; granted: boolean }`

---

### `grant_queue_control` → `queue_control_granted`

**Payload:** `{ targetUserId: string; granted: boolean }`

Admin only. No-op if target is admin. Queue mutations default to admin; this flag lets a viewer add/remove/reorder and skip.

**Emits:** `{ userId: string; granted: boolean }`

---

## Queue

In-memory on `RoomState`. Upcoming items only; `videoUrl` is what is playing now. Cleared on server restart / empty room, same as live playback. Not written to Postgres (`rooms.video_url` stays the create-room URL).

Cap: **20** items. URLs must be `http:` / `https:`.

### `queue_add` → `queue_state`

**Payload:** `{ url: string }`

Admin or `queueControl`. Invalid URL / full queue → `FORBIDDEN` (in-room; does not disconnect).

### `queue_remove` → `queue_state`

**Payload:** `{ itemId: string }`

### `queue_reorder` → `queue_state`

**Payload:** `{ itemIds: string[] }` — must be a permutation of current upcoming ids.

### `queue_state`

**Broadcast:**

```ts
{
  videoUrl: string;
  queue: Array<{ id: string; url: string }>;
}
```

### `video_ended` → `queue_state` + `playback_sync`

**Payload:** none (`{}`)

Any participant. If the queue is empty, ignored. Otherwise the server shifts the next item, sets `videoUrl`, resets playback to `{ status: 'playing', positionMs: 0 }`, and broadcasts `queue_state` then `playback_sync` **with `videoUrl`**. Advances are debounced (~2s) so every client’s ended event does not skip twice. Admin “Next” emits this same event.

---

## Moderation

### `mute_user` → `user_muted`

**Payload:** `{ targetUserId: string; muted: boolean }`  

Admin. Sets `muted` and `mutedByAdmin`.  

**Emits:** `{ userId: string; muted: boolean; byAdmin: true }`

---

### `self_mute` → `user_muted` / `error`

**Payload:** `{ muted: boolean }`  

If `mutedByAdmin` and client tries to unmute → `FORBIDDEN`.  

**Emits:** `{ userId: string; muted: boolean; byAdmin: false }`

---

### `kick_user` → `user_kicked` + `user_left`

**Payload:** `{ targetUserId: string }`  

Admin; cannot kick self. Target gets `user_kicked`; room gets `user_left`.

---

### `ban_user` → `user_banned` + `user_left`

**Payload:** `{ targetUserId: string }`  

Admin. Upserts `room_bans`, then same removal as kick with `user_banned` to target.

---

### `transfer_admin` → `admin_changed`

**Payload:** `{ targetUserId: string }`  

Current admin becomes viewer (playback control cleared); target becomes admin with playback control.

**Emits:** `{ newAdminId: string }`

---

## Chat

### `chat_message` (bidirectional)

**Client payload:** `{ text?: string; roomUid?: string }`  

`roomUid` falls back to `socket.data.roomUid`. Sender must be a participant. Empty text ignored; text clipped to **2000** chars.

**Server broadcast to room:**

```ts
{
  id: string;        // msg-<timestamp>-<hex>
  userId: string;
  username: string;
  text: string;
  timestamp: number; // epoch ms
}
```

Not persisted. Lost on leave/restart/room close.

---

## Reactions

Ephemeral overlay only — not chat, not stored.

### `send_reaction` → `reaction_received`

**Client payload:** `{ emoji: string }`

Allowlist: `🔥 😂 ❤️ 👏 😮 😢`. Unknown emoji ignored. Rate-limited to **1 / 500ms** per user per room; excess is **silent-dropped** (no `error`, no disconnect).

**Server broadcast to room:**

```ts
{ userId: string; emoji: string; timestamp: number }
```

---

## WebRTC signaling

All three relay events share the same pattern: sender must be in a room; payload must include `targetUserId` of another participant; server forwards to that participant’s socket and adds `fromUserId`.

ICE credentials are minted separately and sent only to the joiner — never on `room_state`.

### `rtc_ice_config`

**Direction:** server → joiner (after a successful `join_room`)

**Payload:**

```ts
{
  iceServers: Array<{
    urls: string | string[];
    username?: string;
    credential?: string;
  }>;
  ttlSec: number; // 0 when Twilio is unset or NTS failed (STUN-only fallback)
}
```

When `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` are set, `iceServers` comes from Twilio NTS (STUN + TURN + TURNS, time-limited). Otherwise, or if Twilio is unreachable, the server emits a public STUN-only list so join still succeeds. Clients must wait for this event before creating `RTCPeerConnection` / `simple-peer`.

### `rtc_offer` / `rtc_answer` / `rtc_ice_candidate`

**Client → server (example):**

```ts
{
  targetUserId: string;
  payload?: unknown; // SDP / ICE — opaque to server
  // other fields are forwarded as-is
}
```

**Server → target:**

```ts
{
  ...original,
  fromUserId: string;
}
```

No media flows through this server — signaling only.

---

## Heartbeat (server-initiated)

Every **5 seconds**, for each non-empty in-memory room:

1. If status is `playing`, advance `positionMs` / `serverTime` via `computePlaybackPosition`
2. Emit `playback_sync` to the room (without `videoUrl`)

Clients should treat this as the baseline sync source of truth. `sync_ping` is an on-demand supplement when a client is buffering or has drifted.
