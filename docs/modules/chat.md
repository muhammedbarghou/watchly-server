# Module: chat

**File:** `src/chat/chatHandlers.ts`

## Purpose

Ephemeral text chat inside a live room. Broadcast only — no Postgres writes, no history on rejoin.

## How it works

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

## What not to put here

- Persistence / scrollback (explicitly out of scope for v1)
- Moderation beyond “must be in room” (kicks/bans live in `rooms/`)
- DMs or cross-room chat

## Client notes

Treat chat as fire-and-forget. After disconnect or room close, local UI history is the only record.
