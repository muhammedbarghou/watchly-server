import { db, startServer, nextEvent, silent, joinRoom, seedRoom, seedUsers } from './harness';
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';

let server: Awaited<ReturnType<typeof startServer>>;

before(async () => {
  server = await startServer();
});
after(() => server.close());
beforeEach(() => {
  for (const table of Object.keys(db)) delete db[table];
  seedUsers('alice', 'bob', 'carol');
});

describe('auth', () => {
  test('rejects a socket without a token', async () => {
    await assert.rejects(server.connect(), /Missing auth token/);
  });

  test('rejects an unknown token', async () => {
    await assert.rejects(server.connect('mallory'), /Invalid or expired token/);
  });
});

describe('join_room', () => {
  test('creator becomes admin, others join as viewers', async () => {
    const room = seedRoom();
    const alice = await server.connect('alice');
    const bob = await server.connect('bob');

    const a = await joinRoom(alice, room.uid);
    assert.equal(a.event, 'room_state');
    assert.equal(a.data.adminId, 'alice');

    const joined = nextEvent(alice, ['user_joined']);
    const b = await joinRoom(bob, room.uid);
    assert.equal(b.event, 'room_state');
    assert.equal(b.data.participants.find((p: any) => p.id === 'bob').role, 'viewer');
    assert.equal((await joined).data.user.id, 'bob');
  });

  test('unknown and closed rooms are refused', async () => {
    const closed = seedRoom({ status: 'closed' });
    const bob = await server.connect('bob');
    assert.equal((await joinRoom(bob, 'nope')).data.code, 'NOT_FOUND');
    assert.equal((await joinRoom(bob, closed.uid)).data.code, 'ROOM_CLOSED');
  });

  test('private room needs the right password', async () => {
    const room = seedRoom({
      visibility: 'private',
      is_private: true,
      password_hash: bcrypt.hashSync('secret', 4),
    });
    const bob = await server.connect('bob');
    assert.equal((await joinRoom(bob, room.uid)).data.code, 'BAD_PASSWORD');
    assert.equal((await joinRoom(bob, room.uid, 'wrong')).data.code, 'BAD_PASSWORD');
    assert.equal((await joinRoom(bob, room.uid, 'secret')).event, 'room_state');
  });

  test('banned users are refused', async () => {
    const room = seedRoom();
    db.room_bans = [{ room_id: room.id, user_id: 'bob' }];
    const bob = await server.connect('bob');
    assert.equal((await joinRoom(bob, room.uid)).data.code, 'BANNED');
  });

  test('capacity is enforced', async () => {
    const room = seedRoom({ max_participants: 1 });
    await joinRoom(await server.connect('alice'), room.uid);
    assert.equal((await joinRoom(await server.connect('bob'), room.uid)).data.code, 'ROOM_FULL');
  });
});

describe('admin-only actions are checked on the server', () => {
  test('viewer cannot control playback; admin play syncs everyone', async () => {
    const room = seedRoom();
    const alice = await server.connect('alice');
    const bob = await server.connect('bob');
    await joinRoom(alice, room.uid);
    await joinRoom(bob, room.uid);

    const denied = nextEvent(bob, ['error']);
    bob.emit('playback_control', { action: 'play', positionMs: 1000 });
    assert.equal((await denied).data.code, 'FORBIDDEN');

    const synced = nextEvent(bob, ['playback_sync']);
    alice.emit('playback_control', { action: 'play', positionMs: 1000 });
    const sync = (await synced).data;
    assert.equal(sync.status, 'playing');
    assert.equal(sync.positionMs, 1000);
  });

  test('viewer cannot kick', async () => {
    const room = seedRoom();
    const alice = await server.connect('alice');
    const bob = await server.connect('bob');
    await joinRoom(alice, room.uid);
    await joinRoom(bob, room.uid);

    const denied = nextEvent(bob, ['error']);
    bob.emit('kick_user', { targetUserId: 'alice' });
    assert.equal((await denied).data.code, 'FORBIDDEN');
  });

  test('ban removes the user and blocks rejoin', async () => {
    const room = seedRoom();
    const alice = await server.connect('alice');
    const bob = await server.connect('bob');
    await joinRoom(alice, room.uid);
    await joinRoom(bob, room.uid);

    const banned = nextEvent(bob, ['user_banned']);
    alice.emit('ban_user', { targetUserId: 'bob' });
    assert.equal((await banned).data.userId, 'bob');
    assert.equal(db.room_bans.length, 1);
    assert.equal((await joinRoom(bob, room.uid)).data.code, 'BANNED');
  });
});

describe('room lifecycle', () => {
  test('creator leaving closes the room for everyone', async () => {
    const room = seedRoom();
    const alice = await server.connect('alice');
    const bob = await server.connect('bob');
    await joinRoom(alice, room.uid);
    await joinRoom(bob, room.uid);

    const closed = nextEvent(bob, ['error']);
    alice.emit('leave_room');
    assert.equal((await closed).data.code, 'ROOM_CLOSED');
    assert.equal(room.status, 'closed');
  });
});

describe('invites', () => {
  test('only friends can be invited; an invite skips the password once', async () => {
    const room = seedRoom({
      visibility: 'private',
      is_private: true,
      password_hash: bcrypt.hashSync('secret', 4),
    });
    db.friendships = [{ id: 'f1', requester_id: 'alice', recipient_id: 'bob', status: 'accepted' }];
    const alice = await server.connect('alice');
    const bob = await server.connect('bob');
    await joinRoom(alice, room.uid);

    const notFriend = nextEvent(alice, ['error']);
    alice.emit('invite_to_room', { roomUid: room.uid, targetUserId: 'carol' });
    assert.equal((await notFriend).data.code, 'FORBIDDEN');

    const invited = nextEvent(bob, ['room_invited']);
    alice.emit('invite_to_room', { roomUid: room.uid, targetUserId: 'bob' });
    assert.equal((await invited).data.roomUid, room.uid);
    assert.equal((await joinRoom(bob, room.uid)).event, 'room_state');
  });
});

describe('chat', () => {
  test('non-participants cannot post; long messages are capped', async () => {
    const room = seedRoom();
    const alice = await server.connect('alice');
    const carol = await server.connect('carol');
    await joinRoom(alice, room.uid);

    const quiet = silent(alice, 'chat_message');
    carol.emit('chat_message', { roomUid: room.uid, text: 'sneaky' });
    assert.equal(await quiet, true);

    const msg = nextEvent(alice, ['chat_message']);
    alice.emit('chat_message', { text: 'x'.repeat(3000) });
    assert.equal((await msg).data.text.length, 2000);
  });
});
