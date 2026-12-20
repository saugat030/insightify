// Must stay the first import: later modules read process.env when they load.
import "./env";
import { Worker } from "bullmq";
import { QUEUE_NAMES } from "@/lib/queue/queues";
import { workerConnection } from "@/lib/queue/connection";
import { processMaintenance } from "./processors/maintenance";

const workers: Worker[] = [
  new Worker(QUEUE_NAMES.maintenance, processMaintenance, {
    connection: workerConnection(),
    concurrency: 1,
  }),
];

for (const worker of workers) {
  const tag = `[worker:${worker.name}]`;
  worker.on("ready", () => console.log(`${tag} ready, waiting for jobs`));
  worker.on("active", (job) =>
    console.log(`${tag} ${job.name}#${job.id} started (attempt ${job.attemptsStarted})`),
  );
  worker.on("completed", (job, result) =>
    console.log(`${tag} ${job.name}#${job.id} completed`, result),
  );
  worker.on("failed", (job, err) =>
    console.error(`${tag} ${job?.name}#${job?.id} failed: ${err.message}`),
  );
  // A worker died mid-job; its lock expired and the job goes back to waiting.
  worker.on("stalled", (jobId) => console.warn(`${tag} job #${jobId} stalled, requeued`));
  // Without an 'error' listener a Redis hiccup becomes an uncaught exception.
  worker.on("error", (err) => console.error(`${tag} error:`, err.message));
}

// close() stops taking new jobs and waits for active ones, so a deploy or
// Ctrl+C doesn't abandon work mid-flight (it would otherwise stall and rerun).
let closing = false;
async function shutdown(signal: NodeJS.Signals) {
  if (closing) return;
  closing = true;
  console.log(`[worker] ${signal}: finishing active jobs before exit`);
  await Promise.all(workers.map((w) => w.close()));
  console.log("[worker] closed cleanly");
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
