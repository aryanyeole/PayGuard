import type { Redis } from 'ioredis';

export interface StoredIdempotencyRecord {
  requestHash: string;
  statusCode: number;
  body: unknown;
}

// How long (seconds) a distributed lock is held before auto-expiring.
// 30s is enough for any reasonable request but prevents stale locks on crash.
const LOCK_TTL_SECONDS = 30;

export class IdempotencyService {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
  ) {}

  private responseKey(key: string): string {
    return `idempotency:response:${key}`;
  }

  private lockKey(key: string): string {
    return `idempotency:lock:${key}`;
  }

  /**
   * Retrieve a previously stored idempotency record from Redis.
   * Returns null on cache miss (first request or TTL expired).
   */
  async getStoredResponse(key: string): Promise<StoredIdempotencyRecord | null> {
    const raw = await this.redis.get(this.responseKey(key));
    if (raw === null) return null;
    return JSON.parse(raw) as StoredIdempotencyRecord;
  }

  /**
   * Persist the response for a completed request.
   * Uses EX so the entry expires automatically after the configured TTL (default 24h).
   */
  async storeResponse(key: string, record: StoredIdempotencyRecord): Promise<void> {
    await this.redis.set(
      this.responseKey(key),
      JSON.stringify(record),
      'EX',
      this.ttlSeconds,
    );
  }

  /**
   * Attempt to acquire an in-flight lock for this idempotency key using SET NX EX.
   * Returns true if the lock was acquired (this request is the first in-flight).
   * Returns false if another request with the same key is already executing.
   */
  async acquireLock(key: string): Promise<boolean> {
    const result = await this.redis.set(
      this.lockKey(key),
      '1',
      'NX',
      'EX',
      LOCK_TTL_SECONDS,
    );
    return result === 'OK';
  }

  /**
   * Release the in-flight lock. Called in a finally block to ensure the lock
   * is always freed even if the request fails after acquiring it.
   */
  async releaseLock(key: string): Promise<void> {
    await this.redis.del(this.lockKey(key));
  }
}
