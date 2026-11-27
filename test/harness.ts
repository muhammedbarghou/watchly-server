// Must be imported before anything from src/: config.ts reads env at import time.
// Empty Twilio vars stop dotenv from loading real ones, so joins get STUN-only config offline.
Object.assign(process.env, {
  SUPABASE_URL: 'http://localhost:1',
  SUPABASE_SECRET_KEY: 'test-secret',
  CORS_ORIGIN: 'http://localhost:3000',
  TWILIO_ACCOUNT_SID: '',
  TWILIO_AUTH_TOKEN: '',
});

import { AddressInfo } from 'net';
import { randomUUID } from 'crypto';
import { io as ioClient, Socket } from 'socket.io-client';
import { supabase } from '../src/supabase';
import { createRealtimeServer } from '../src/app';

type Row = Record<string, any>;

/** In-memory tables standing in for Supabase Postgres. */
export const db: Record<string, Row[]> = {};

// Fake for the slice of the PostgREST builder the server uses.
class Query implements PromiseLike<{ data: any; error: null }> {
  private filters: ((r: Row) => boolean)[] = [];
  private patch?: Row;

  constructor(private table: string) {}

  private rows(): Row[] {
    return (db[this.table] ??= []);
  }

  private matches(): Row[] {
    return this.rows().filter((r) => this.filters.every((f) => f(r)));
  }

  select() { return this; }
  order() { return this; }
  limit() { return this; }

  eq(col: string, val: unknown) {
    this.filters.push((r) => r[col] === val);
    return this;
  }

  is(col: string, val: unknown) {
    this.filters.push((r) => (r[col] ?? null) === val);
    return this;
  }

  /** Supports only `a.eq.x,b.eq.y`. */
  or(expr: string) {
    const parts = expr.split(',').map((p) => p.split('.eq.'));
    this.filters.push((r) => parts.some(([col, val]) => r[col] === val));
    return this;
  }

  update(patch: Row) {
    this.patch = patch;
    return this;
  }

  insert(row: Row) {
    this.rows().push({ id: randomUUID(), ...row });
    return Promise.resolve({ data: null, error: null });
  }

  upsert(row: Row) {
    const exists = this.rows().some((r) => Object.keys(row).every((k) => r[k] === row[k]));
    if (!exists) this.rows().push({ id: randomUUID(), ...row });
    return Promise.resolve({ data: null, error: null });
  }

  maybeSingle() {
    return Promise.resolve({ data: this.matches()[0] ?? null, error: null });
  }

  then<A, B>(onOk?: (v: { data: any; error: null }) => A, onErr?: (e: unknown) => B) {
    if (this.patch) for (const r of this.matches()) Object.assign(r, this.patch);
    const data = this.patch ? null : this.matches();
    return Promise.resolve({ data, error: null as null }).then(onOk, onErr) as any;
  }
}

(supabase as any).from = (table: string) => new Query(table);
// A token is accepted when it equals the id of a row in `users`.
(supabase.auth as any).getUser = async (token: string) => {
  const user = (db.users ?? []).find((u) => u.id === token);
  return user
    ? { data: { user: { id: user.id } }, error: null }
    : { data: { user: null }, error: new Error('invalid') };
};

export async function startServer() {
  const { httpServer, io } = createRealtimeServer();
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  const url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
  const clients: Socket[] = [];

  return {
    url,
    /** Connects as `userId`; rejects with the server's connect error message. */
    connect(token?: string): Promise<Socket> {
      const socket = ioClient(url, {
        auth: token ? { token } : {},
        transports: ['websocket'],
        reconnection: false,
      });
      clients.push(socket);
      return new Promise((resolve, reject) => {
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', (err) => reject(err));
      });
    },
    async close() {
      clients.forEach((c) => c.disconnect());
      await new Promise<void>((resolve) => io.close(() => resolve()));
    },
  };
}

/** Resolves with the first of `events` that `socket` receives. */
export function nextEvent(
  socket: Socket,
  events: string[],
  timeoutMs = 2000
): Promise<{ event: string; data: any }> {
  return new Promise((resolve, reject) => {
    const handlers = events.map((event) => {
      const h = (data: any) => done({ event, data });
      socket.once(event, h);
      return [event, h] as const;
    });
    const timer = setTimeout(() => done(null), timeoutMs);
    function done(result: { event: string; data: any } | null) {
      clearTimeout(timer);
      handlers.forEach(([e, h]) => socket.off(e, h));
      if (result) resolve(result);
      else reject(new Error(`timed out waiting for ${events.join(' | ')}`));
    }
  });
}

/** Resolves true if `event` does NOT arrive within `ms`. */
export function silent(socket: Socket, event: string, ms = 200): Promise<boolean> {
  return nextEvent(socket, [event], ms).then(
    () => false,
    () => true
  );
}

export async function joinRoom(socket: Socket, roomUid: string, password?: string) {
  const reply = nextEvent(socket, ['room_state', 'error']);
  socket.emit('join_room', { roomUid, password });
  return reply;
}

let seq = 0;

/** Seeds a room row (unique uid per call) and returns it. */
export function seedRoom(overrides: Row = {}): Row {
  seq += 1;
  const room = {
    id: `room-db-${seq}`,
    uid: `room-${seq}`,
    name: `Room ${seq}`,
    created_by: 'alice',
    video_url: 'https://example.com/video.mp4',
    password_hash: null,
    is_private: false,
    visibility: 'public',
    status: 'active',
    max_participants: 8,
    ...overrides,
  };
  (db.rooms ??= []).push(room);
  return room;
}

export function seedUsers(...ids: string[]) {
  db.users = ids.map((id) => ({ id, username: id, avatar_url: null }));
}
