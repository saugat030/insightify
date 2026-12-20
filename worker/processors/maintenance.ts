import { UnrecoverableError, type Job } from "bullmq";
import type { JobData } from "@/lib/queue/queues";

const MAX_HOLD_MS = 60_000;

export async function processMaintenance(job: Job) {
  switch (job.name) {
    case "ping": {
      const { sentAt, holdMs = 0 } = job.data as JobData<"maintenance", "ping">;
      const heldMs = Math.min(Math.max(holdMs, 0), MAX_HOLD_MS);
      if (heldMs > 0) await new Promise((resolve) => setTimeout(resolve, heldMs));
      // queuedMs = time spent in Redis before a worker claimed it.
      return { pong: true, queuedMs: (job.processedOn ?? Date.now()) - sentAt, heldMs };
    }
    default:
      // A job name nothing handles will never succeed; don't spend retries on it.
      throw new UnrecoverableError(`Unknown maintenance job "${job.name}"`);
  }
}
