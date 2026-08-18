const windows = new Map<string, number[]>();

/**
 * Sliding-window rate limiter.
 * Returns true if the action is allowed, false if rate-limited.
 */
export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number
): boolean {
  const now = Date.now();
  const cutoff = now - windowMs;
  const timestamps = (windows.get(key) ?? []).filter((t) => t > cutoff);

  if (timestamps.length >= limit) {
    windows.set(key, timestamps);
    return false;
  }

  timestamps.push(now);
  windows.set(key, timestamps);
  return true;
}

/** Default: 10 attempts per 60s for join_room / request_access */
export const JOIN_RATE_LIMIT = 10;
export const JOIN_RATE_WINDOW_MS = 60_000;

/** 1 reaction per 500ms per user per room */
export const REACTION_RATE_LIMIT = 1;
export const REACTION_RATE_WINDOW_MS = 500;

/** 1 sync_ping per 500ms per user per room */
export const SYNC_PING_RATE_LIMIT = 1;
export const SYNC_PING_RATE_WINDOW_MS = 500;
