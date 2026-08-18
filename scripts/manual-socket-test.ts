/**
 * Manual Socket.io smoke test.
 *
 * Usage:
 *   TEST_TOKEN_A=<supabase_access_jwt> \
 *   TEST_TOKEN_B=<supabase_access_jwt> \
 *   TEST_ROOM_UID=<room_uid> \
 *   npx ts-node --transpile-only scripts/manual-socket-test.ts
 *
 * Optional:
 *   SERVER_URL=http://localhost:4000
 *   TEST_PASSWORD=...            # for private rooms
 *   TEST_PUBLIC_ROOM_UID=...     # public open-join + access-request rejection
 */
import { io, Socket } from 'socket.io-client';

const SERVER_URL = process.env.SERVER_URL || 'http://localhost:4000';
const TOKEN_A = process.env.TEST_TOKEN_A;
const TOKEN_B = process.env.TEST_TOKEN_B;
const ROOM_UID = process.env.TEST_ROOM_UID;
const PASSWORD = process.env.TEST_PASSWORD;
const PUBLIC_ROOM_UID = process.env.TEST_PUBLIC_ROOM_UID;

function fail(msg: string): never {
  console.error(`FAIL: ${msg}`);
  process.exit(1);
}

function connect(token: string, label: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(SERVER_URL, {
      auth: { token },
      transports: ['websocket'],
    });

    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`${label}: connection timeout`));
    }, 8_000);

    socket.on('connect', () => {
      clearTimeout(timer);
      console.log(`${label}: connected (${socket.id})`);
      resolve(socket);
    });

    socket.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(new Error(`${label}: connect_error — ${err.message}`));
    });
  });
}

function once<T>(socket: Socket, event: string, timeoutMs = 8_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

async function main(): Promise<void> {
  if (!TOKEN_A || !TOKEN_B || !ROOM_UID) {
    fail('Set TEST_TOKEN_A, TEST_TOKEN_B, and TEST_ROOM_UID');
  }

  console.log('1) Reject missing token');
  {
    const bad = io(SERVER_URL, { auth: {}, transports: ['websocket'] });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        bad.close();
        reject(new Error('expected connect_error for missing token'));
      }, 5_000);
      bad.on('connect_error', (err) => {
        clearTimeout(timer);
        console.log(`   got expected reject: ${err.message}`);
        bad.close();
        resolve();
      });
      bad.on('connect', () => {
        clearTimeout(timer);
        bad.close();
        reject(new Error('missing token was accepted'));
      });
    });
  }

  console.log('2) Connect two authenticated clients');
  const a = await connect(TOKEN_A, 'A');
  const b = await connect(TOKEN_B, 'B');

  console.log('3) A joins room');
  const joinPayload = PASSWORD
    ? { roomUid: ROOM_UID, password: PASSWORD }
    : { roomUid: ROOM_UID };

  const aStatePromise = once<{ adminId: string; participants: { id: string; role: string }[] }>(
    a,
    'room_state'
  );
  a.emit('join_room', joinPayload);
  const aState = await aStatePromise;
  console.log(`   A room_state participants=${aState.participants.length}`);

  console.log('4) B joins; A should see user_joined');
  const bJoinedOnA = once<{ user: { id: string } }>(a, 'user_joined');
  const bStatePromise = once<{ participants: unknown[] }>(b, 'room_state');
  b.emit('join_room', joinPayload);
  const [bState] = await Promise.all([bStatePromise, bJoinedOnA]);
  console.log(`   B room_state participants=${bState.participants.length}`);

  console.log('5) Non-admin playback should be FORBIDDEN');
  const adminId = aState.adminId;
  const nonAdmin = aState.participants.find((p) => p.id === adminId) ? b : a;
  const adminSocket = nonAdmin === b ? a : b;

  const forbidden = once<{ code: string }>(nonAdmin, 'error');
  nonAdmin.emit('playback_control', { action: 'play', positionMs: 0 });
  const err = await forbidden;
  if (err.code !== 'FORBIDDEN') fail(`expected FORBIDDEN, got ${err.code}`);
  console.log('   got FORBIDDEN');

  console.log('6) Admin playback_control → both get playback_sync');
  const syncA = once(adminSocket, 'playback_sync');
  const syncB = once(nonAdmin, 'playback_sync');
  adminSocket.emit('playback_control', { action: 'play', positionMs: 1_000 });
  await Promise.all([syncA, syncB]);
  console.log('   both received playback_sync');

  console.log('7) Chat relay');
  const chatA = once<{ text: string; userId: string }>(a, 'chat_message');
  const chatB = once<{ text: string }>(b, 'chat_message');
  a.emit('chat_message', { text: 'hello watchly' });
  const [msg] = await Promise.all([chatA, chatB]);
  if (msg.text !== 'hello watchly') fail('chat text mismatch');
  console.log('   chat ok');

  console.log('8) Leave / user_left');
  const left = once<{ userId: string }>(a, 'user_left');
  b.emit('leave_room');
  await left;
  console.log('   user_left received');

  a.close();
  b.close();

  if (PUBLIC_ROOM_UID) {
    console.log('9) Public room open join, counts, and access-request rejection');
    const pubA = await connect(TOKEN_A, 'A-public');
    const pubB = await connect(TOKEN_B, 'B-public');

    const pubCountOnB = once<{ roomUid: string; participantCount: number }>(
      pubB,
      'public_room_count'
    );
    const pubState = once<{ participants: unknown[] }>(pubA, 'room_state');
    pubA.emit('join_room', { roomUid: PUBLIC_ROOM_UID });
    await pubState;
    const countUpdate = await pubCountOnB;
    if (countUpdate.roomUid !== PUBLIC_ROOM_UID) {
      fail(`public_room_count uid mismatch: ${countUpdate.roomUid}`);
    }
    if (countUpdate.participantCount < 1) {
      fail('public_room_count expected at least 1 participant');
    }
    console.log(`   public_room_count=${countUpdate.participantCount}`);

    const snapshot = once<{ rooms: { roomUid: string; participantCount: number }[] }>(
      pubB,
      'public_room_counts'
    );
    pubB.emit('get_public_room_counts', {});
    const counts = await snapshot;
    const listed = counts.rooms.find((room) => room.roomUid === PUBLIC_ROOM_UID);
    if (!listed) fail('public room missing from get_public_room_counts snapshot');
    console.log(`   snapshot count=${listed.participantCount}`);

    const forbiddenAccess = once<{ code: string }>(pubB, 'error');
    pubB.emit('request_access', { roomUid: PUBLIC_ROOM_UID });
    const accessErr = await forbiddenAccess;
    if (accessErr.code !== 'FORBIDDEN') {
      fail(`expected FORBIDDEN on public request_access, got ${accessErr.code}`);
    }
    console.log('   public request_access FORBIDDEN');

    pubB.emit('join_room', { roomUid: PUBLIC_ROOM_UID });
    await once(pubB, 'room_state');
    console.log('   B joined public room without password');

    pubA.close();
    pubB.close();
  } else {
    console.log('9) Skip public-room checks (set TEST_PUBLIC_ROOM_UID to enable)');
  }

  console.log('10) Join rate limit');
  {
    const limiter = await connect(TOKEN_A, 'A-rate');
    const fakeUid = `rate${Date.now().toString(36).slice(-6)}`;
    let limited = false;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const errPromise = once<{ code: string }>(limiter, 'error', 3_000).catch(() => null);
      limiter.emit('join_room', { roomUid: fakeUid });
      const err = await errPromise;
      if (err?.code === 'RATE_LIMITED') {
        limited = true;
        break;
      }
    }
    limiter.close();
    if (!limited) fail('expected RATE_LIMITED after repeated join_room attempts');
    console.log('   RATE_LIMITED ok');
  }

  console.log('PASS (ROOM_FULL and BANNED reuse the same join_room gates for public rooms)');
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
