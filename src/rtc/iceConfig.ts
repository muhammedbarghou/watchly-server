import { config } from '../config';

const FALLBACK_STUN_URLS = ['stun:stun.l.google.com:19302'];
const CACHE_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const TWILIO_TIMEOUT_MS = 5000;
const DEFAULT_TTL_SEC = 86400;

export type IceServer = {
  urls: string | string[];
  username?: string;
  credential?: string;
};

export type IceConfigPayload = {
  iceServers: IceServer[];
  ttlSec: number;
};

export const STUN_ONLY_ICE_CONFIG: IceConfigPayload = {
  iceServers: [{ urls: FALLBACK_STUN_URLS }],
  ttlSec: 0,
};

type CacheEntry = {
  payload: IceConfigPayload;
  expiresAt: number;
};

let cache: CacheEntry | null = null;
let loggedTwilioFailure = false;

const twilioConfigured = (): boolean =>
  Boolean(config.twilioAccountSid && config.twilioAuthToken);

const normalizeIceServers = (raw: unknown): IceServer[] => {
  if (!Array.isArray(raw)) return STUN_ONLY_ICE_CONFIG.iceServers;

  const servers: IceServer[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const urls = rec.urls ?? rec.url;
    if (typeof urls === 'string') {
      servers.push(toIceServer(urls, rec));
      continue;
    }
    if (Array.isArray(urls)) {
      const list = urls.filter((u): u is string => typeof u === 'string');
      if (list.length === 0) continue;
      servers.push(toIceServer(list, rec));
    }
  }

  return servers.length > 0 ? servers : STUN_ONLY_ICE_CONFIG.iceServers;
};

const toIceServer = (
  urls: string | string[],
  rec: Record<string, unknown>,
): IceServer => {
  const server: IceServer = { urls };
  if (typeof rec.username === 'string') server.username = rec.username;
  if (typeof rec.credential === 'string') server.credential = rec.credential;
  return server;
};

const fetchTwilioIceConfig = async (): Promise<IceConfigPayload> => {
  const sid = config.twilioAccountSid as string;
  const token = config.twilioAuthToken as string;
  const res = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Tokens.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
      },
      signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS),
    },
  );

  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }

  const data = (await res.json()) as {
    ice_servers?: unknown;
    ttl?: string | number;
  };
  const ttlSec = Number(data.ttl);
  return {
    iceServers: normalizeIceServers(data.ice_servers),
    ttlSec: Number.isFinite(ttlSec) && ttlSec > 0 ? ttlSec : DEFAULT_TTL_SEC,
  };
};

const logTwilioFailure = (err: unknown): void => {
  if (loggedTwilioFailure) return;
  loggedTwilioFailure = true;
  const message = err instanceof Error ? err.message : 'unknown error';
  console.error(`Twilio NTS unavailable, using STUN-only ICE (${message})`);
};

export const getIceConfig = async (): Promise<IceConfigPayload> => {
  if (!twilioConfigured()) {
    return STUN_ONLY_ICE_CONFIG;
  }

  const now = Date.now();
  if (cache && cache.expiresAt > now) {
    return cache.payload;
  }

  try {
    const payload = await fetchTwilioIceConfig();
    loggedTwilioFailure = false;
    const ttlMs = payload.ttlSec * 1000;
    cache = {
      payload,
      expiresAt: now + Math.max(0, ttlMs - CACHE_REFRESH_BUFFER_MS),
    };
    return payload;
  } catch (err) {
    logTwilioFailure(err);
    if (cache) return cache.payload;
    return STUN_ONLY_ICE_CONFIG;
  }
};
