import type { RedisOptions } from "bullmq";

// Deliberately NOT lib/redis.ts: that client times commands out at 500ms, which
// would kill BullMQ's blocking reads. See docs/BACKGROUND_JOBS.md §13.2.

function queueRedisUrl(): string {
  const url = process.env.QUEUE_REDIS_URL;
  if (!url) throw new Error("QUEUE_REDIS_URL is not set");
  return url;
}

// For Worker / QueueEvents. BullMQ forces maxRetriesPerRequest=null on these so
// blocking reads can wait indefinitely and survive reconnects.
export function workerConnection(): RedisOptions {
  return { url: queueRedisUrl() };
}

// For Queue (producers in HTTP handlers): reject commands while disconnected
// instead of buffering them, so a dead Redis fails the request quickly.
export function producerConnection(): RedisOptions {
  return { url: queueRedisUrl(), enableOfflineQueue: false };
}
