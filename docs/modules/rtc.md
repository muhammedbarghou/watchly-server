# Module: rtc

**File:** `src/rtc/signalingHandlers.ts`

## Purpose

Relay WebRTC signaling for mesh voice between participants in the same room. This server does **not** process media or act as an SFU.

## How it works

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

## What not to put here

- STUN/TURN configuration (client concern)
- Media mixing / recording
- A second signaling channel (use this Socket.io connection only)
- SFU / LiveKit — deferred beyond v1 for larger rooms

## Client notes

Build a mesh: each pair of participants exchanges offer/answer/ICE via these events. Mute state from room events (`user_muted`) should drive whether the local mic is enabled; the relay still works either way.
