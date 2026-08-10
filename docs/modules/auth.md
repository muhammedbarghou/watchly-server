# Module: auth

**Files:** `src/auth/verifySocket.ts`, `src/auth/socketTypes.ts`  
**Also:** `src/rooms/socketRegistry.ts` (registered during auth)

## Purpose

Ensure every Socket.io connection belongs to a real Supabase user before any room/chat/RTC handlers run. Attach identity onto `socket.data` for the rest of the process.

## How it works

1. `io.use(verifySocket)` runs on every handshake (`src/index.ts`).
2. Reads `socket.handshake.auth.token`.
3. Calls `supabase.auth.getUser(token)` with the service-role client.
4. On success: sets `socket.data.userId`, registers `userId → socket.id` in `socketRegistry`.
5. On disconnect (listener attached in middleware): unregisters that mapping if it still points at this socket.
6. On failure: `next(new Error(...))` — client sees `connect_error`.

## Types (`socketTypes.ts`)

```ts
type SocketData = {
  userId: string;
  roomUid?: string; // set by room handlers after join
};
```

`roomUid` is **not** set by auth; room handlers own it after `join_room` / clear it on leave.

## What not to put here

- Room membership checks (belong in `rooms/`)
- Business rules for admin/ban
- Persisting sessions — JWT validation is per connection; no local session store

## Client requirement

Pass the Supabase **access token** (not the refresh token) in `auth.token` when creating the Socket.io client. When the access token expires, reconnect with a refreshed token.
