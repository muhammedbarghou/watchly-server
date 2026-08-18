# Module: chat

**Files:** `src/chat/chatHandlers.ts`, `src/chat/reactionHandlers.ts`

## Purpose

Ephemeral text chat and emoji reactions inside a live room. Broadcast only — no Postgres writes, no history on rejoin.

## Chat

1. Client emits `chat_message` with `{ text, roomUid? }`.
2. Room is resolved from `socket.data.roomUid` or payload `roomUid`.
3. Sender must exist in that room’s in-memory participants.
4. Text is trimmed; empty ignored; clipped to **2000** characters.
5. Server emits `chat_message` to `io.to(roomUid)` with a generated id, username from participant state, and server timestamp.

```ts
{
  id: string;       // msg-<Date.now()>-<6 hex chars>
  userId: string;
  username: string;
  text: string;
  timestamp: number;
}
```

## Reactions

1. Client emits `send_reaction` with `{ emoji }`.
2. Sender must be a participant; emoji must be in `🔥 😂 ❤️ 👏 😮 😢`.
3. Rate-limited (`REACTION_RATE_LIMIT` / `REACTION_RATE_WINDOW_MS` in `util/rateLimit.ts`): 1 per 500ms. Excess is silent-dropped — no `error`, no disconnect.
4. Server emits `reaction_received` `{ userId, emoji, timestamp }` to the room.

Reactions are overlay-only. They never appear in chat and vanish on refresh.

## What not to put here

- Persistence / scrollback (explicitly out of scope)
- Moderation beyond “must be in room” (kicks/bans live in `rooms/`)
- DMs or cross-room chat
- Queue / playback (live in `rooms/`)

## Client notes

Treat chat and reactions as fire-and-forget. After disconnect or room close, local UI history is the only record.
