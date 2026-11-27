import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computePlaybackPosition, toPublicParticipant, Participant } from '../src/rooms/types';
import { checkRateLimit } from '../src/util/rateLimit';
import { addPendingApproval, consumePendingApproval } from '../src/rooms/roomState';

test('computePlaybackPosition advances only while playing', () => {
  assert.equal(computePlaybackPosition({ status: 'paused', positionMs: 5000, serverTime: 0 }, 9000), 5000);
  assert.equal(computePlaybackPosition({ status: 'playing', positionMs: 5000, serverTime: 1000 }, 3500), 7500);
});

test('checkRateLimit allows `limit` hits per window, then blocks', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const key = 'unit:rate';
  assert.equal(checkRateLimit(key, 2, 1000), true);
  assert.equal(checkRateLimit(key, 2, 1000), true);
  assert.equal(checkRateLimit(key, 2, 1000), false);
  t.mock.timers.tick(1001);
  assert.equal(checkRateLimit(key, 2, 1000), true);
});

test('toPublicParticipant grants admins playback and queue control implicitly', () => {
  const base: Participant = {
    userId: 'u', username: 'u', avatarUrl: null, role: 'viewer',
    playbackControl: false, queueControl: false, muted: false, mutedByAdmin: false,
    socketId: 's', joinedAt: 0,
  };
  assert.deepEqual(
    [toPublicParticipant(base).hasPlaybackControl, toPublicParticipant(base).hasQueueControl],
    [false, false]
  );
  const admin = toPublicParticipant({ ...base, role: 'admin' });
  assert.deepEqual([admin.hasPlaybackControl, admin.hasQueueControl], [true, true]);
});

test('pending approvals are one-shot', () => {
  addPendingApproval('unit-room', 'bob');
  assert.equal(consumePendingApproval('unit-room', 'bob'), true);
  assert.equal(consumePendingApproval('unit-room', 'bob'), false);
});
