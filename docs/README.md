# Watchly realtime server

Node/Express + Socket.io backend for Watchly watch parties. This process is the **authoritative** source of live room state (participants, playback, queue, ephemeral chat/reactions) and relays WebRTC signaling for voice.

Durable data (accounts, room configs, friendships, bans) lives in Supabase Postgres. Live playback position and presence live only in this server’s memory.

## Quick start

```bash
# create .env with required vars — see ops.md
npm install
npm run dev            # tsx watch on PORT (default 4000)
```

Docker:

```bash
docker compose up --build
```

Health check: `GET /health` → `{ "status": "ok" }`.

## Docs map

| Doc | What’s in it |
|---|---|
| [architecture.md](./architecture.md) | System flow, authority model, memory vs Postgres |
| [protocol.md](./protocol.md) | Full Socket.io event catalog (the client API) |
| [ops.md](./ops.md) | Env vars, Docker, deploy notes |
| [modules/auth.md](./modules/auth.md) | JWT handshake, `socket.data` |
| [modules/rooms.md](./modules/rooms.md) | Join/leave, admin, playback, queue, in-memory state |
| [modules/chat.md](./modules/chat.md) | Ephemeral text chat and emoji reactions |
| [modules/rtc.md](./modules/rtc.md) | WebRTC offer/answer/ICE relay + Twilio ICE config |

Agent/dev invariants also live under `.cursor/rules/` (`realtime.mdc`, `data.mdc`). Those stay short; these docs explain behavior.

## Source layout

```
src/
  index.ts              Express + Socket.io bootstrap
  config.ts             Env loading
  supabase.ts           Service-role Supabase client
  auth/                 Socket auth middleware
  rooms/                Room lifecycle, playback, moderation
  chat/                 Chat + reaction broadcast
  rtc/                  WebRTC signaling relay + ICE config minting
  util/                 Rate limiting
scripts/
  manual-socket-test.ts Manual smoke test against a running server
```

## Updating these docs

When you change an event name, payload, or error code, update **[protocol.md](./protocol.md)** in the same change. Architecture and module pages only need edits when responsibilities or flows shift.
