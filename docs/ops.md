# Ops

## Requirements

- Node.js **≥ 22**
- Supabase project (Auth + Postgres) with service role or secret key
- Frontend origin for CORS (e.g. local Next.js on `:3000`)

## Environment variables

Loaded by `src/config.ts` via `dotenv`.

| Variable | Required | Description |
|---|---|---|
| `PORT` | no | Listen port (default `4000`) |
| `CORS_ORIGIN` | yes | Allowed browser origin for Express + Socket.io CORS |
| `SUPABASE_URL` | yes | Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | one of | Preferred server key for Auth + DB |
| `SUPABASE_SECRET_KEY` | one of | Fallback if service role unset (`sb_secret_...`) |
| `TWILIO_ACCOUNT_SID` | no | Twilio NTS Account SID (with token: STUN+TURN credentials) |
| `TWILIO_AUTH_TOKEN` | no | Twilio NTS Auth Token. If either Twilio var is unset, joiners get public STUN only |

The publishable/anon key is **not** used by this server. Do not commit real secrets; keep them in `.env` (gitignored) or your host’s secret store. Never expose Twilio credentials to the Next.js client (`NEXT_PUBLIC_*`).

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | `tsx watch src/index.ts` |
| `npm run build` | `tsc` → `dist/` |
| `npm start` | `node dist/index.js` |
| `npm run test:manual` | `scripts/manual-socket-test.ts` against a running server |

## Docker

`Dockerfile`: multi-stage build (Node 22 slim) → production image runs `node dist/index.js`, exposes `4000`.

`docker-compose.yml`: builds the service, maps `4000:4000`, loads `.env`. There is **no coturn service** — TURN cannot run on Render (HTTPS/WebSockets only; no public UDP or relay port range). Production TURN is Twilio NTS.

```bash
docker compose up --build
```

## Health

`GET /health` → `{ "status": "ok" }`  

Useful for load balancer / Render health checks. Does not verify Supabase or Twilio connectivity.

## Deploy notes (Render)

- This Socket.io process is a Web Service: clients connect over `wss://`. Set `PORT` if the platform injects it (Render does).
- Scale horizontally only with care: **live room state is in-process memory**. Multiple replicas without sticky sessions / shared state will split rooms. v1 assumption: single instance.
- Process restart clears in-memory rooms, chat, and the Twilio ICE-token cache; DB `rooms.status` and `room_bans` survive.
- Ensure `CORS_ORIGIN` matches the production frontend origin exactly.
- Voice NAT traversal: set `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` on the Render service. After join, the server emits `rtc_ice_config` with time-limited `iceServers`. Without these vars (or if NTS fails), joiners get public STUN only — voice will fail on symmetric NAT / many mobile networks.
- Do not run coturn on Render. Verify minted credentials with a TURN tester, then a cellular + Wi‑Fi pair (`candidateType: relay` in `chrome://webrtc-internals`).

## Manual socket test

`scripts/manual-socket-test.ts` exercises connect + basic room flows. Run the server first, then:

```bash
TEST_TOKEN_A=<supabase_access_jwt> \
TEST_TOKEN_B=<supabase_access_jwt> \
TEST_ROOM_UID=<room_uid> \
npm run test:manual
```

Optional: `SERVER_URL` (default `http://localhost:4000`), `TEST_PASSWORD` for private rooms.
