# Module: rtc

**Files:** `src/rtc/signalingHandlers.ts`, `src/rtc/iceConfig.ts`

## Purpose

Relay WebRTC signaling for mesh voice between participants in the same room, and mint ICE (STUN/TURN) config for joiners. This server does **not** process media or act as an SFU.

## Signaling

`registerSignalingHandlers` binds three events to the same relay helper:

- `rtc_offer`
- `rtc_answer`
- `rtc_ice_candidate`

For each emit:

1. Resolve the sender’s room (`socket.data.roomUid` or `findRoomBySocketId`)
2. Confirm sender is a participant
3. Resolve `data.targetUserId` to that participant’s current `socketId`
4. Forward the event to that socket, spreading the original payload and adding `fromUserId`

Opaque fields (SDP, ICE candidates, etc.) pass through untouched.

## ICE config (server concern)

TURN cannot run on Render (no public UDP / relay port range). Production uses [Twilio Network Traversal Service](https://www.twilio.com/docs/stun-turn). `getIceConfig` in `iceConfig.ts`:

- If `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` are set, `POST` Twilio `Tokens.json`, normalize `ice_servers` (`url` / `urls`) into `{ urls, username?, credential? }[]`
- Cache the result in process memory until ~5 minutes before `ttl`
- On missing credentials, timeout, or HTTP error: return a public STUN-only list. Join never fails because of Twilio.

After a successful `join_room`, the room handler emits `room_state` then `rtc_ice_config` to **that joiner only**. Credentials are not part of `PublicRoomState`.

## What not to put here

- Media mixing / recording
- A second signaling channel (use this Socket.io connection only)
- SFU / LiveKit — deferred beyond v1 for larger rooms
- Static TURN passwords in the client bundle
- coturn / a TURN container on Render

## Client contract

1. After `join_room`, wait for `rtc_ice_config` before creating `RTCPeerConnection` / `simple-peer`.
2. Pass `iceServers` through as-is; keep `iceTransportPolicy: 'all'` (P2P first, TURN fallback). Do not force `'relay'` in production.
3. Keep using existing `rtc_offer` / `rtc_answer` / `rtc_ice_candidate` on this Socket.io connection.
4. If `connectionState === 'failed'`, show “Voice unavailable on this network”; do not kick them from the room. Text chat and playback still work.
5. Never put Twilio SID/token in `NEXT_PUBLIC_*` — only this server talks to NTS.
6. Mute state from room events (`user_muted`) should drive whether the local mic is enabled; the relay still works either way.
