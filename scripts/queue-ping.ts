// Round trip through the queue: enqueue a ping, wait for the worker's reply.
//   npm run queue:ping            (with `npm run worker` running in another terminal)
//   npm run queue:ping -- 20000   (worker holds the job 20s: try stopping it meanwhile)
import "../worker/env";
import { QueueEvents } from "bullmq";
import { enqueue, getQueue, QUEUE_NAMES } from "@/lib/queue/queues";
import { workerConnection } from "@/lib/queue/connection";

const holdMs = Number(process.argv[2] ?? 0) || 0;
const WAIT_MS = holdMs + 10_000;

async function main() {
  const events = new QueueEvents(QUEUE_NAMES.maintenance, { connection: workerConnection() });
  // Listen before adding, or a fast worker's 'completed' event goes by unseen.
  await events.waitUntilReady();
  try {
    const job = await enqueue("maintenance", "ping", { sentAt: Date.now(), holdMs });
    console.log(`enqueued maintenance:ping #${job.id}, waiting up to ${WAIT_MS / 1000}s`);
    const result = await job.waitUntilFinished(events, WAIT_MS);
    console.log("worker replied:", result);
  } finally {
    await events.close();
    await getQueue("maintenance").close();
  }
}

main().catch((err) => {
  console.error("ping failed:", err instanceof Error ? err.message : err);
  console.error("Is the worker running? Start it with `npm run worker`.");
  process.exit(1);
});
