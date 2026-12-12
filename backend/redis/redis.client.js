import Redis from 'ioredis';
import * as dotenv from 'dotenv';
import { describeRedisTarget, redactRedisSecrets } from './redis-log-safe.js';

dotenv.config();


const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
// REDIS_URL may contain a password: logs only ever show this credential-free host:port form.
const redisTarget = describeRedisTarget(redisUrl);

const memoryLocks = new Map();
const memoryRateLimits = new Map();

let isConnected = false;

export const redis = new Redis(redisUrl, {
  maxRetriesPerRequest: 1,
  retryStrategy(times) {
    if (times > 3) {
      console.warn('[Redis] Connection failed, using in-memory fallback store');
      return null;
    }
    return Math.min(times * 100, 2000);
  },
  lazyConnect: true,
});

redis.on('connect', () => {
  isConnected = true;
  console.log('[Redis] Connected successfully to', redisTarget);
});

redis.on('error', (err) => {
  isConnected = false;
  console.warn('[Redis] Connection warning:', redactRedisSecrets(err && err.message, redisUrl));
});

redis.connect().catch(() => {});

/**
 * Acquire a distributed lock for attempt_recovery
 */
export async function acquireLock(key, ttlSeconds = 60) {
  try {
    if (isConnected) {
      const result = await redis.set(key, 'locked', 'EX', ttlSeconds, 'NX');
      return result === 'OK';
    }
  } catch (e) {}

  const now = Date.now();
  const existingExpiry = memoryLocks.get(key);
  if (existingExpiry && existingExpiry > now) {
    return false;
  }
  memoryLocks.set(key, now + ttlSeconds * 1000);
  return true;
}

/**
 * Release a lock
 */
export async function releaseLock(key) {
  try {
    if (isConnected) {
      await redis.del(key);
      return;
    }
  } catch (e) {}
  memoryLocks.delete(key);
}

/**
 * Rate limit check for send_recovery_message
 */
export async function checkRateLimit(key, maxAttempts = 1, windowSeconds = 3600) {
  try {
    if (isConnected) {
      const current = await redis.incr(key);
      if (current === 1) {
        await redis.expire(key, windowSeconds);
      }
      return current <= maxAttempts;
    }
  } catch (e) {}

  const now = Date.now();
  const windowStart = now - windowSeconds * 1000;
  const timestamps = (memoryRateLimits.get(key) || []).filter(t => t > windowStart);
  
  if (timestamps.length >= maxAttempts) {
    return false;
  }
  
  timestamps.push(now);
  memoryRateLimits.set(key, timestamps);
  return true;
}

/**
 * Current attempt count for a rate-limit key without consuming an attempt.
 */
export async function peekRateLimit(key, windowSeconds = 3600) {
  try {
    if (isConnected) {
      const current = await redis.get(key);
      return current ? parseInt(current, 10) || 0 : 0;
    }
  } catch (e) {}

  const windowStart = Date.now() - windowSeconds * 1000;
  return (memoryRateLimits.get(key) || []).filter(t => t > windowStart).length;
}

/**
 * Reset a rate-limit key (e.g. after a successful login).
 */
export async function clearRateLimit(key) {
  try {
    if (isConnected) {
      await redis.del(key);
    }
  } catch (e) {}
  memoryRateLimits.delete(key);
}

/**
 * Check and set idempotency key (returns true if first time, false if duplicate)
 */
export async function checkIdempotency(key, ttlSeconds = 86400) {
  try {
    if (isConnected) {
      const result = await redis.set(key, '1', 'EX', ttlSeconds, 'NX');
      return result === 'OK';
    }
  } catch (e) {}

  const now = Date.now();
  const existingExpiry = memoryLocks.get(key);
  if (existingExpiry && existingExpiry > now) {
    return false; // Duplicate
  }
  memoryLocks.set(key, now + ttlSeconds * 1000);
  return true; // First time
}

/**
 * Fast-path idempotency markers (Redis, in-memory fallback). NOT the source of truth: a marker is
 * written only AFTER PostgreSQL has durably recorded the event (processed_events), so a present
 * marker always means "already done", and a missing / expired one just falls through to the database.
 */
export async function hasIdempotencyMarker(key) {
  try {
    if (isConnected) return (await redis.exists(key)) === 1;
  } catch (e) {}
  const expiry = memoryLocks.get(key);
  return Boolean(expiry && expiry > Date.now());
}

export async function setIdempotencyMarker(key, ttlSeconds = 86400) {
  try {
    if (isConnected) {
      await redis.set(key, '1', 'EX', ttlSeconds);
      return;
    }
  } catch (e) {}
  memoryLocks.set(key, Date.now() + ttlSeconds * 1000);
}

/** Removes a marker (what a TTL expiry does); used by tests to prove the database still deduplicates. */
export async function forgetIdempotencyMarker(key) {
  try {
    if (isConnected) await redis.del(key);
  } catch (e) {}
  memoryLocks.delete(key);
  memoryCache.delete(key);
}

/**
 * Fast-path cache of a small JSON value (e.g. the summary of an already-accepted ingestion event).
 * Like the markers above it is only a cache: written after the database commit, and a miss simply
 * falls through to PostgreSQL. Returns null on a miss or any Redis problem.
 */
const memoryCache = new Map();
export async function getCachedJson(key) {
  try {
    if (isConnected) {
      const raw = await redis.get(key);
      return raw ? JSON.parse(raw) : null;
    }
  } catch (e) {
    return null;
  }
  const hit = memoryCache.get(key);
  return hit && hit.expiresAt > Date.now() ? hit.value : null;
}

export async function setCachedJson(key, value, ttlSeconds = 86400) {
  try {
    if (isConnected) {
      await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
      return;
    }
  } catch (e) {}
  memoryCache.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
}

/**
 * Disconnect Redis client cleanly
 */
export async function disconnectRedis() {
  try {
    if (isConnected) {
      await redis.quit();
      isConnected = false;
    }
  } catch (e) {
    try {
      redis.disconnect();
    } catch (_) {}
  }
}
