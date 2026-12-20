import { Queue, type Job, type JobsOptions } from "bullmq";
import { producerConnection } from "./connection";

export const QUEUE_NAMES = {
  maintenance: "maintenance",
} as const;

// Payload for every job, by queue then job name. The one place job shapes live.
export interface JobMap {
  maintenance: {
    // holdMs makes it a slow job, for watching shutdown and stall recovery.
    ping: { sentAt: number; holdMs?: number };
  };
}

export type QueueName = keyof JobMap;
export type JobName<Q extends QueueName> = keyof JobMap[Q] & string;
export type JobData<Q extends QueueName, N extends JobName<Q>> = JobMap[Q][N];

// Retries plus retention, so finished jobs don't accumulate in Redis forever.
export const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: "exponential", delay: 2_000 },
  removeOnComplete: { age: 60 * 60, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 60 * 60 },
};

// Bounds the wait when Redis is unreachable on a cold start (see connection.ts).
const ENQUEUE_TIMEOUT_MS = 2_000;

// One Queue per name per process, cached across hot reloads like lib/redis.ts.
declare global {
  var __bullQueues: Map<QueueName, Queue> | undefined;
}

export function getQueue(name: QueueName): Queue {
  global.__bullQueues ??= new Map();
  let queue = global.__bullQueues.get(name);
  if (!queue) {
    queue = new Queue(QUEUE_NAMES[name], {
      connection: producerConnection(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
    queue.on("error", (err) => console.error(`[QUEUE_ERROR:${name}]`, err.message));
    global.__bullQueues.set(name, queue);
  }
  return queue;
}

export async function enqueue<Q extends QueueName, N extends JobName<Q>>(
  queue: Q,
  name: N,
  data: JobData<Q, N>,
  opts?: JobsOptions,
): Promise<Job> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Timed out enqueueing ${queue}:${name}; is the queue Redis up?`)),
      ENQUEUE_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([getQueue(queue).add(name, data, opts), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
