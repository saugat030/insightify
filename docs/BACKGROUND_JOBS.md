# Background Jobs with BullMQ — Concepts & Plan

> A learning-first document. Part I explains what background jobs are, why they
> exist, and how BullMQ actually executes them on top of Redis. Part II maps
> that onto Insightify's real code. Part III is the phased build plan.
>
> Read Part I even if you want to skip to the code — the implementation choices
> in Part II only make sense once the mechanics in Part I are clear.

- **Status:**

  | Phase | State |
  | --- | --- |
  | 0 — Foundations (queue Redis, connections, worker process, Docker) | ✅ **Built and verified** — dev and production container; see [§16](#16-phase-0--as-built) |
  | 1 — Link ingestion | 📋 Designed, not started |
  | 2 — Email queue | 📋 Designed, not started |
  | 3 — Scheduled maintenance | 📋 Designed, not started |
  | 4 — Observability | 📋 Optional |

- **Library:** `bullmq@6.7.10` (Redis backend via the project's existing `ioredis@6`)
- **Related:** [`DEPLOY.md`](./DEPLOY.md) (Redis in Compose, nginx),
  [`AUTHENTICATION.md`](./AUTHENTICATION.md) (the OTP email flow)

---

## Table of contents

**Part I — Concepts**

1. [The problem background jobs solve](#1-the-problem-background-jobs-solve)
2. [What a job queue is](#2-what-a-job-queue-is)
3. [Why Redis, and what BullMQ is](#3-why-redis-and-what-bullmq-is)
4. [The four objects you work with](#4-the-four-objects-you-work-with)
5. [How a job is actually executed](#5-how-a-job-is-actually-executed)
6. [The job lifecycle](#6-the-job-lifecycle)
7. [Retries, backoff, and idempotency](#7-retries-backoff-and-idempotency)
8. [Concurrency vs. rate limiting](#8-concurrency-vs-rate-limiting)
9. [Repeatable jobs (cron)](#9-repeatable-jobs-cron)
10. [Failure modes you must plan for](#10-failure-modes-you-must-plan-for)
11. [When NOT to use a background job](#11-when-not-to-use-a-background-job)

**Part II — Insightify**

12. [Where this applies in this codebase](#12-where-this-applies-in-this-codebase)
13. [Constraints this repo imposes](#13-constraints-this-repo-imposes)

**Part III — Plan**

14. [Phased build plan](#14-phased-build-plan)
15. [Open decisions](#15-open-decisions)

**Part IV — As built**

16. [Phase 0 — as built](#16-phase-0--as-built)

---

# Part I — Concepts

## 1. The problem background jobs solve

### The request/response contract

An HTTP request is a **synchronous contract**: the client asks, and holds a
connection open until the server answers. Everything the server does before
answering is time the user spends staring at a spinner.

That contract is fine when the work is fast and reliable. It breaks down when
the work is:

| Property | Why it breaks the request |
| --- | --- |
| **Slow** | The user waits. Browsers, load balancers and nginx all have timeouts (commonly 30–60s) that will cut the connection out from under you. |
| **Dependent on a third party** | You have handed your response time to someone else's uptime. |
| **Failure-prone** | A retry means the *user* has to retry, and redo everything that already succeeded. |
| **Not needed for the answer** | The user does not actually need the result to carry on with what they were doing. |

### The concrete case in this repo

`POST /api/links` ([`app/api/links/route.ts`](../app/api/links/route.ts)) does
this inline, inside the request handler:

```
scrapeUrl(url)                  → HTTP fetch to an arbitrary site, 15s timeout
getAiAnalysis(textContent, …)   → Gemini API call, typically 2–10s
Link.create({ … })              → finally, a response
```

Worst case the user holds a spinner for ~25 seconds in
[`new-link-form.tsx`](../app/_components/new-link-form.tsx). And if Gemini
returns a 503 on the last step, the scrape — which succeeded and took 15
seconds — is **thrown away**. The user gets an error and starts over.

This is the canonical shape of work that belongs in the background: slow,
I/O-bound, third-party-dependent, retryable, and not required for the user to
continue.

### What "move it to the background" means

Instead of *doing* the work during the request, you **record the intent to do
the work** and answer immediately:

```
Before:  POST /api/links → [scrape 15s] → [Gemini 8s] → 201 Created          (~23s)
After:   POST /api/links → [write "pending" row, enqueue job] → 202 Accepted  (~50ms)
                                      ↓
                            a separate process picks the job up
                            and does the work on its own time
```

Response time collapses from seconds to milliseconds. The work still happens —
just not while anyone is waiting, and now with retries, because nobody's
connection is tied to it.

**The trade-off you are buying:** the system becomes *asynchronous*. The client
no longer gets the result in the response, so you need a way to tell it when the
work finished (polling, server-sent events, or websockets), and your data model
needs to represent "not done yet". That complexity is the price. It is worth
paying for 20-second jobs; it is **not** worth paying for 50ms ones.

---

## 2. What a job queue is

A job queue has exactly three roles. Keep these names straight — every queueing
system uses them.

```
   ┌───────────┐   add()    ┌──────────────┐   pull    ┌────────────┐
   │ PRODUCER  │ ─────────▶ │    BROKER    │ ◀──────── │   WORKER   │
   │           │            │  (the queue) │           │            │
   │ API route │            │    Redis     │  ack/fail │  processor │
   └───────────┘            └──────────────┘ ─────────▶└────────────┘
```

- **Producer** — whoever decides work needs doing. In Insightify this is a
  Next.js route handler. It does not do the work; it writes a **job** (a small
  JSON payload describing the work) into the queue and returns.
- **Broker** — durable storage that holds jobs until someone takes them, and
  tracks which jobs are waiting, running, done or failed. This is Redis.
- **Worker** — a **separate long-running process** that pulls jobs off the queue
  and executes them.

### The part people get wrong

> **A worker is a separate process, not a function you call.**

This is the single most important mental shift. `npm run dev` starts your
Next.js server. A worker is a *second thing you also start* — `npm run worker` —
that connects to the same Redis, runs forever, and has no HTTP server at all.
They communicate **only** through Redis. Neither imports the other.

That separation is exactly what makes background jobs useful:

- The worker can crash and restart without taking down your website.
- The worker can be slow without making any HTTP request slow.
- You can run **ten** workers and one web server, or one worker and ten web
  servers, scaling each independently.
- A deploy can restart the web tier while jobs sit safely in Redis.

### Why not just "fire and forget" with a promise?

A tempting shortcut is to simply not await the slow work:

```ts
// ❌ Don't do this
scrapeAndAnalyze(url);          // no await
return NextResponse.json({ ok: true }, { status: 202 });
```

This returns fast, and it is **wrong**, for reasons worth internalising:

1. **It dies with the process.** Deploy, crash, OOM kill, container restart, or
   a serverless function freezing after the response — the work vanishes with no
   record that it ever existed.
2. **No retries.** A transient Gemini 503 silently loses the work forever.
3. **No visibility.** You cannot answer "is it running?", "did it fail?", "how
   many are queued?" — there is no state anywhere.
4. **No backpressure.** 500 users paste a link at once, you make 500 concurrent
   Gemini calls, blow your quota, and get rate-limited into failure.
5. **It competes with your web server.** The same event loop that serves HTTP
   requests is now doing the slow work, so your "fast" endpoint slows everything
   else down anyway.

A job queue is the fire-and-forget pattern made **durable, retryable,
observable and throttled**. That list is what you are actually buying.

---

## 3. Why Redis, and what BullMQ is

### Why Redis is a good broker

Redis is in-memory, which makes it fast, and single-threaded, which makes it
**atomic** — a critical property here. The core problem of a queue is:

> Two workers ask for a job at the same moment. Exactly one must get it.

With Redis, the "take a job" operation runs as a single uninterrupted unit, so
there is no window in which both workers see the same waiting job. Redis also
ships **Lua scripting**, which lets a library run a whole multi-step operation
("move this job from waiting to active, stamp a lock on it, record a timestamp,
emit an event") as one atomic script. That is how BullMQ gets its correctness
guarantees.

Redis also gives you the right data structures for free:

| Redis type | What the queue uses it for |
| --- | --- |
| **List** | FIFO order of waiting jobs |
| **Sorted set** | Delayed jobs (score = timestamp when due), prioritised jobs, completed/failed history |
| **Hash** | The job itself — its data, options, attempt count, return value |
| **Stream** | The event log (`completed`, `failed`, `progress`) other processes subscribe to |
| **String with TTL** | Locks that expire automatically if a worker dies |

You already run Redis for rate limiting, so adding a queue costs no new
infrastructure — only configuration (see
[§13](#13-constraints-this-repo-imposes); this matters more than it sounds).

### What BullMQ is

**BullMQ** is a Node.js job queue library written in TypeScript. It is the
rewrite and successor of the older **Bull** library, by the same author. It is
*not* a service you run — it is a package you `npm install`, which implements a
queue **protocol on top of Redis** using those data structures and Lua scripts.

Important consequence: **there is no BullMQ server.** The "queue" is just a set
of Redis keys named `bull:<queueName>:*`. If you `redis-cli` into your instance
you can see them. Your producer process and your worker process both speak the
same protocol to the same keys. That is the whole architecture.

Alternatives worth knowing exist — **Graphile Worker** and **pg-boss**
(Postgres-backed, no Redis), **Temporal** (durable workflow engine, far
heavier), cloud queues like **SQS**. BullMQ is right here because you already
have Redis, it is Node-native, and its feature set (retries, rate limiting,
cron, priorities, flows) covers everything in this plan.

---

## 4. The four objects you work with

BullMQ's API is small. Almost everything is one of these four classes.

### `Queue` — the producer side

Lives in your web process. Used to **add** jobs. Adding is a single fast Redis
round-trip, a few milliseconds.

```ts
import { Queue } from "bullmq";

const linkQueue = new Queue("link-ingest", { connection });

await linkQueue.add(
  "process-link",              // job NAME — lets one queue carry several kinds of work
  { linkId: "6724…", url },    // job DATA — must be JSON-serialisable
  { attempts: 3 }              // job OPTIONS — retries, delay, priority, dedupe id
);
```

Three things to note:

- **Job data is JSON.** It is serialised into Redis. You cannot put a Mongoose
  document, a class instance, a function or a database connection in it. Put
  **IDs**, not objects — the worker re-reads from Mongo. This also keeps the
  payload small and avoids acting on stale data.
- **Never put secrets in job data.** It sits in Redis in plaintext and shows up
  in any monitoring UI.
- A `Queue` keeps a Redis connection open. Create **one per queue per process**
  and reuse it — do not construct one per request.

### `Worker` — the consumer side

Lives in your **separate worker process**. You give it a queue name and an async
function (the *processor*). BullMQ handles everything else: fetching, locking,
retrying and recording the outcome.

```ts
import { Worker } from "bullmq";

const worker = new Worker(
  "link-ingest",                       // must match the Queue name exactly
  async (job) => {                     // the processor
    const { linkId, url } = job.data;

    await job.updateProgress(10);
    const scraped = await scrapeUrl(url);

    await job.updateProgress(50);
    const analysis = await getAiAnalysis(scraped.textContent, …);

    await Link.findByIdAndUpdate(linkId, { …analysis, status: "ready" });
    return { title: scraped.title };   // stored as the job's return value
  },
  { connection, concurrency: 5 }
);
```

The contract is simply:

- **The promise resolves** → the job is `completed`. The resolved value is
  stored in Redis as the job's return value.
- **The promise rejects** → the job `failed`. BullMQ records the error message
  and stack, then retries if attempts remain.

That is it. You never manually acknowledge or delete a job.

### `QueueEvents` — watching from elsewhere

A worker knows about its own jobs. If a **different** process — your web server —
wants to know when a job finishes, so it can push an update to a browser, it
subscribes with `QueueEvents`, which reads the Redis Stream the workers write
to.

```ts
const events = new QueueEvents("link-ingest", { connection });
events.on("completed", ({ jobId, returnvalue }) => { … });
events.on("failed",    ({ jobId, failedReason }) => { … });
events.on("progress",  ({ jobId, data }) => { … });
```

This is what you would build a server-sent-events endpoint on. If you poll a
status field in Mongo instead, you do not need this at all.

### `Job` — the unit of work itself

The object handed to your processor. The useful parts:

| Property / method | What it is for |
| --- | --- |
| `job.id` | Unique id. Auto-incrementing, or yours if you pass `jobId`. |
| `job.data` | The payload you enqueued. |
| `job.attemptsMade` | How many times this has already been tried — use it to branch on the last attempt. |
| `job.updateProgress(n)` | Report progress (number or object). Emits an event; stored on the job. |
| `job.log(msg)` | Append a line to the job's log, visible in monitoring UIs. |
| `job.getState()` | `waiting` / `active` / `completed` / `failed` / `delayed`. |

---

## 5. How a job is actually executed

This is the section worth re-reading. "A worker picks up a job" hides several
mechanisms that explain every failure mode you will hit later.

### Step by step

**1. The producer adds the job.**
A Lua script writes a Redis **hash** at `bull:link-ingest:42` holding the job's
data, options and metadata, then pushes `42` onto the **waiting** list. One
atomic round-trip. The HTTP handler returns.

**2. The worker is blocked, waiting.**
The worker does *not* poll in a loop — that would burn CPU and Redis bandwidth
doing nothing. It issues a **blocking** Redis command and sleeps on the socket.
Redis wakes it the instant work appears. Near-zero latency, near-zero idle cost.

> This is why a worker needs its **own** Redis connection with no command
> timeout — a blocking call legitimately hangs for seconds or minutes. See
> [§13](#13-constraints-this-repo-imposes); this repo's existing client is
> configured in a way that would break it.

**3. The worker atomically claims the job.**
A Lua script moves the id from **waiting** to **active** and, in the same atomic
unit, writes a **lock** key with a TTL (`lockDuration`, default 30s). Atomicity
is the point: there is no instant where the job is claimed-but-unlocked, or
popped-but-lost.

**4. Your processor runs.**
BullMQ calls your async function. While it runs, the worker **renews the lock**
in the background at roughly half the lock duration — a heartbeat saying "still
alive, still working on it".

**5. The outcome is recorded.**
Resolved → moved to the **completed** sorted set, return value saved, a
`completed` event written to the stream. Rejected → either back to **waiting**
(or **delayed**, if backoff is configured) for another attempt, or into the
**failed** sorted set if attempts are exhausted.

### Why the lock exists

Picture the worker being `kill -9`'d mid-Gemini-call. No code of yours runs. The
job sits in **active** forever and nothing retries it — unless something
notices.

The lock is that something. It has a TTL and stops being renewed the moment the
worker dies. A periodic **stalled check** looks for jobs in `active` whose lock
has expired, concludes the worker is gone, and moves them back to `waiting` to
be retried. A job that stalls repeatedly (default: more than once) is failed
outright, so a job that reliably kills its worker cannot loop forever.

Recovery is not instant. The check runs every `stalledInterval` (30s) and works
in two passes, so a job abandoned by a dead worker typically sits for **30–60+
seconds** before it runs again. Measured here: ~60s (see
[§16](#verification-performed)).

**The consequence you must design around:** a job can run **more than once**.
Not often, but it will happen. Therefore —

> **Processors must be idempotent.** Running the same job twice must not produce
> two charges, two emails, or two database rows.

This is the single most important rule in background job design, and
[§7](#7-retries-backoff-and-idempotency) is about how to satisfy it.

### Concurrency is cooperative, not parallel

`concurrency: 5` means the worker keeps up to 5 jobs in flight **on one Node.js
event loop**. Node is single-threaded, so this only helps while your processor is
`await`ing I/O — network, database, disk. That is exactly our case: scraping and
Gemini calls are almost entirely waiting.

If a processor did heavy **CPU** work (parsing a huge document, image
processing, crypto), it would block the event loop and stall the other four jobs
*and* anything else in that process. For that, BullMQ supports **sandboxed
processors**: point the worker at a file path instead of a function and it forks
a child process per job. Not needed here — be aware it exists.

---

## 6. The job lifecycle

Every job is in exactly one state. Knowing the set makes debugging far easier.

```
                    add({ delay })
                         │
                         ▼
                    ┌─────────┐   when due    ┌─────────┐
     add() ────────▶│ delayed │──────────────▶│ waiting │◀──────┐
                    └─────────┘               └────┬────┘       │
                                                   │            │
                                        worker claims it        │ retry
                                                   ▼            │ (with backoff,
                                              ┌─────────┐       │  via delayed)
                                              │ active  │       │
                                              └────┬────┘       │
                               ┌───────────────────┴──────┐     │
                     resolves  │                          │ rejects
                               ▼                          ▼     │
                        ┌───────────┐              attempts left? ─┘
                        │ completed │                    │ no
                        └───────────┘                    ▼
                                                   ┌──────────┐
                                                   │  failed  │
                                                   └──────────┘
```

Plus two more:

- **`paused`** — the whole queue is stopped; jobs accumulate and nothing is
  claimed. Useful during an incident: `await queue.pause()`.
- **`stalled`** — transient. A job in `active` whose lock expired; the checker
  returns it to `waiting`.

### Completed and failed jobs are kept — clean up after them

By default BullMQ retains finished jobs in Redis so you can inspect them. On a
busy queue that is an unbounded memory leak. Always set retention:

```ts
await queue.add(name, data, {
  removeOnComplete: { age: 3600, count: 1000 },  // keep 1h, max 1000
  removeOnFail:     { age: 24 * 3600 },          // keep failures a day — you want to read these
});
```

Keep failures longer than successes. A failed job in Redis holds the error and
stack trace, and is **replayable** with `job.retry()` once you have fixed the
bug. That is effectively a dead-letter queue, and it is one of the real wins
over fire-and-forget: a bad deploy that failed 200 jobs becomes a loop that
retries 200 jobs, not 200 lost links.

---

## 7. Retries, backoff, and idempotency

### Retries and backoff

```ts
await queue.add("process-link", data, {
  attempts: 3,
  backoff: { type: "exponential", delay: 2000 },  // waits ~2s, ~4s, ~8s
});
```

On failure the job goes to **delayed** until the backoff elapses, then back to
**waiting**. Exponential backoff matters: if Gemini is rate-limiting you,
retrying immediately three times makes it worse. Backing off gives the
dependency room to recover.

### Not every failure deserves a retry

Retrying a **permanent** failure wastes time and quota. A 404 from a scraped URL
will be a 404 on all three attempts.

```ts
import { UnrecoverableError } from "bullmq";

if (err instanceof ScrapeError && err.code === "not_found") {
  throw new UnrecoverableError(err.message);   // fail now, skip remaining attempts
}
throw err;                                      // transient — let BullMQ retry
```

The existing `ScrapeError` codes in [`lib/scraper.ts`](../lib/scraper.ts) map
onto this split almost perfectly:

| `ScrapeErrorCode` | Retry? |
| --- | --- |
| `invalid_url`, `not_found`, `not_html`, `no_content` | ❌ permanent — fail now |
| `timeout`, `unreachable`, `server_error` | ✅ transient — retry |
| `blocked` | ❌ mostly permanent (bot wall or paywall), except 429 which is transient |

That table is a good example of domain knowledge the queue cannot infer — you
have to encode it.

### Idempotency

Because [§5](#5-how-a-job-is-actually-executed) showed a job can run twice,
every processor must be safe to re-run. Three techniques:

**1. Update, do not insert.** Create the row in the *producer*, pass its id, and
have the worker `findByIdAndUpdate`. Running twice just writes the same fields
again. This is why the plan creates the `Link` document in the route handler
rather than in the worker.

**2. Deterministic `jobId` for deduplication.** If a job with that id already
exists, `add()` is a no-op:

```ts
await queue.add("process-link", data, { jobId: `link:${linkId}` });
```

Double-submits from an impatient user collapse into one job. The id is freed
once the job is removed, so retention settings and dedupe interact — know that.

**3. Guard on state.** For things that genuinely cannot be repeated — sending an
email, charging a card — check and mark before acting:

```ts
if (user.otpSentAt > job.data.issuedAt) return;   // a newer code was already sent
```

---

## 8. Concurrency vs. rate limiting

These sound similar and solve different problems. Mixing them up is a common
source of blown API quotas.

**Concurrency** = how many jobs one worker runs *at the same time*.
It protects **your** process from overload.

```ts
new Worker(name, processor, { concurrency: 5 });
```

**Rate limiting** = how many jobs run *per unit of time*, across every worker
sharing the queue, coordinated through Redis.
It protects **someone else's** service — and your quota with it.

```ts
new Worker(name, processor, {
  limiter: { max: 10, duration: 60_000 },   // ≤ 10 jobs per minute, cluster-wide
});
```

Why both are needed here: Gemini has a requests-per-minute quota on the free
tier. Concurrency alone does not bound rate — five fast jobs finish and five
more start immediately. The limiter is what guarantees you stay under quota no
matter how many workers you run. When the limit is hit BullMQ delays jobs rather
than failing them, which is exactly the behaviour you want: the backlog drains
slowly instead of erroring out.

Note this is a *different* layer from [`lib/rateLimit.ts`](../lib/rateLimit.ts),
which limits **inbound** user requests. The queue limiter governs **outbound**
calls to third parties. Both are rate limiting; they face opposite directions.

---

## 9. Repeatable jobs (cron)

BullMQ can add a job on a schedule, with no system crontab involved. In current
BullMQ this is a **Job Scheduler**:

```ts
await queue.upsertJobScheduler(
  "nightly-cleanup",                  // scheduler id — stable, so upsert replaces
  { pattern: "0 3 * * *" },           // cron: 03:00 daily (a tz option is available)
  { name: "cleanup", data: {} }
);
```

Older Bull/BullMQ code uses `queue.add(name, data, { repeat: { … } })`. Same
idea; `upsertJobScheduler` is the current API and is easier to reason about,
because re-running it updates the schedule instead of creating a duplicate.

**Why this beats a system cron job:**

- It lives in your repo, versioned with the code, not on one server's crontab.
- It runs through the same worker, with the same retries, logging and visibility.
- With several app instances it still fires **once** — Redis coordinates it. A
  system cron on three servers fires three times.
- No separate script, environment or deploy mechanism to maintain.

### But check whether the database already does it

A cron job is not always the right tool for cleanup. **MongoDB TTL indexes**
delete documents on their own once a date field passes. This repo already uses
one: `RefreshToken` has `index({ expires: 1 }, { expireAfterSeconds: 0 })`, so
expired tokens disappear without any job.

Rule of thumb: **if the cleanup is "delete this whole document after time X",
use a TTL index.** Use a scheduled job only when the work needs logic: updating
fields rather than deleting documents, calling another service, re-enqueueing
work, or making a decision that depends on more than one timestamp. See
[§12.C](#c-scheduled-maintenance) for the cases in this repo that need logic.

---

## 10. Failure modes you must plan for

Things that bite people in production, roughly in order of likelihood.

| # | Failure | Why | Mitigation |
| --- | --- | --- | --- |
| 1 | **Redis evicts your jobs** | With an eviction policy like `allkeys-lru` or `volatile-lru`, Redis deletes keys under memory pressure — including queue keys. Jobs silently vanish. | Redis **must** use `maxmemory-policy noeviction` for a queue. BullMQ warns at startup if it is not. ⚠️ **This repo currently uses `volatile-lru`** — see [§13](#13-constraints-this-repo-imposes). |
| 2 | **Jobs lost on restart** | Redis with persistence off (`--save ""`) keeps everything in RAM only. A restart loses the whole queue. | Enable AOF (`appendonly yes`) on the Redis that holds queues. ⚠️ **This repo currently has persistence off.** |
| 3 | **Worker connection dies mid-job** | Blocking commands need a connection allowed to block and retry indefinitely. | Give workers a dedicated ioredis connection with `maxRetriesPerRequest: null` and no `commandTimeout`. |
| 4 | **A job runs twice** | Lock expiry plus stalled recovery, as in [§5](#5-how-a-job-is-actually-executed). | Idempotent processors ([§7](#7-retries-backoff-and-idempotency)). |
| 5 | **Jobs pile up unnoticed** | Nobody watches queue depth; a dead worker is invisible until users complain. | Expose counts (`queue.getJobCounts()`) on an admin page; alert on waiting count or oldest-job age. |
| 6 | **Redis fills with finished jobs** | Retention defaults keep completed jobs around. | `removeOnComplete` / `removeOnFail` ([§6](#6-the-job-lifecycle)). |
| 7 | **Poison job** | One job crashes the worker every time and gets retried forever. | `maxStalledCount` handles it (the job fails after repeated stalls); add `UnrecoverableError` for known-permanent failures. |
| 8 | **Schema drift between deploys** | Jobs enqueued by old code are processed by new code expecting a different payload. | Version the payload, or make processors tolerant of missing fields. Matters during rolling deploys. |

---

## 11. When NOT to use a background job

The discipline is as useful as the technique. Keep work in the request when:

- **It is fast** (under ~200ms). The queue round-trip plus the async UI is more
  complexity than it saves.
- **The user needs the result to continue.** Logging in, loading a dashboard,
  saving a markdown doc — these must be synchronous. Making them async just
  moves the wait somewhere less obvious.
- **It must be transactional with the request.** If "the request succeeded" must
  imply "the work happened", a queue breaks that — the job can still fail
  afterwards.
- **It is a read.** Reads are answered now, not later. Cache them instead.

Concretely in this repo: **do not** queue the markdown editor's save
(`PUT /api/markdown`), the vault operations, or anything in the auth path that
gates a redirect. Those are correctly synchronous.

---

# Part II — Insightify

## 12. Where this applies in this codebase

### A. Link ingestion — the main event

**File:** [`app/api/links/route.ts`](../app/api/links/route.ts) · **Queue:** `link-ingest`

| | Today | With a worker |
| --- | --- | --- |
| Response time | up to ~25s | ~50ms |
| Gemini fails | scrape work lost, user sees an error | retried with backoff, user never notices |
| Gemini quota | unbounded concurrent calls | limiter caps requests per minute |
| Visibility | none | job states, progress, failure reasons |

**Shape:**

1. `POST /api/links` validates, checks `user.canCreateLink()`, creates the
   `Link` document with `status: "pending"`, enqueues
   `{ linkId, url, category, keyword }`, returns **202** with the pending link.
2. The UI renders a skeleton card immediately.
3. The worker scrapes → analyses → updates the document to `status: "ready"`,
   or `status: "failed"` with a reason.
4. The UI learns about it and swaps the skeleton for the real card.

**New fields on `Link`:** `status` (`pending` | `ready` | `failed`),
`failureReason`, `failureCode`.

**Design points to settle when we build it:**

- **Where does the quota get consumed?** `recordLinkCreated()` currently runs
  after success. If it runs in the producer, a failed scrape still burns quota.
  If it runs in the worker, a user can spam pending links past their tier limit.
  My inclination: consume in the producer, refund in the worker on permanent
  failure — it is the only version that cannot be abused.
- `title` is `required: true` in the schema, but there is no title until the
  scrape finishes. Needs a placeholder, or the field relaxed.
- `aiSummary` must tolerate being empty while pending — the UI already defaults
  it to `[]`.

### B. Email sending

**Files:** [`lib/otpFlow.ts`](../lib/otpFlow.ts), [`lib/mail.ts`](../lib/mail.ts) · **Queue:** `email`

`issueOtp()` awaits `sendMail()`, so registration, password reset and resend all
block on Resend's API. If Resend is slow, signup is slow; if Resend errors, the
user sees a failed registration even though their account exists.

Queueing it makes those endpoints return immediately and retry delivery
automatically. The existing comment in `otpFlow.ts` — *"Saving first means a
failed send leaves a usable code behind"* — already anticipates this split; the
queue completes the idea.

**Idempotency matters more here**: a job that runs twice sends two emails. Guard
with a deterministic `jobId` and a check that the stored OTP still matches the
one the job was created for.

### C. Scheduled maintenance

**Queue:** `maintenance` · **Schedule:** every few minutes for reconciliation, daily for hygiene

**Already handled, so no job needed:** expired `RefreshToken` documents. The TTL
index in [`models/RefreshToken.ts`](../models/RefreshToken.ts) deletes them (see
[§9](#but-check-whether-the-database-already-does-it)).

What a scheduled job is actually for here:

1. **Reconcile stuck links (the main one).** After Phase 1, a link is created as
   `pending` and a job is enqueued in two separate steps. If Redis is wiped,
   the enqueue fails after the insert, or a job is removed without updating
   Mongo, the link stays `pending` forever with a skeleton card that never
   resolves. A reconciliation job finds links that have been `pending` longer
   than N minutes and either re-enqueues them (the deterministic `jobId` makes
   that safe) or marks them `failed`. This pattern is called a **sweeper** or
   **reconciler**, and it exists because a database and a queue cannot be
   written in one atomic transaction. Most production queue setups have one.
2. **Clear expired OTP state.** `otpHash`, `otpExpiresAt` and `otpPurpose` are
   fields on `User`, so a TTL index cannot remove them; TTL indexes delete whole
   documents. `consumeOtp()` already rejects expired codes, so this is hygiene
   (no stale hashes left in the database), not a correctness fix.
3. **Optional, needs a decision: purge never-verified accounts.** Password
   sign-ups with `emailVerified: false` that are older than N days hold an email
   address that its real owner then cannot register. Deleting them frees the
   address. This deletes user data permanently, so it should be a deliberate
   choice and is not part of the default plan.

Item 1 is the most useful one to learn from: it is a scheduled job that
protects the other queues.

---

## 13. Constraints this repo imposes

Four things in the existing setup directly affect the design. These are not
blockers; they are decisions to make deliberately.

### 1. ⚠️ The Redis config is wrong for queues

[`docker-compose.yml`](../docker-compose.yml) runs Redis with:

```yaml
--maxmemory-policy volatile-lru     # ← BullMQ requires noeviction
--save ""                           # ← no persistence; a restart loses the queue
```

Both are *correct* choices for rate limiting — limit counters are disposable and
*should* be evicted. They are *wrong* for a queue, where losing a key means
losing a user's work.

Two ways out:

- **A second Redis service for queues** (`noeviction` + AOF), leaving the rate
  limiter's instance untouched. Correct separation of workloads; costs one more
  container and a few MB.
- **One Redis switched to `noeviction` + AOF.** Simpler, but then rate-limit keys
  cannot be evicted under memory pressure — they do have TTLs, so they still
  expire — and they get written to disk.

### 2. ⚠️ `getRedis()` cannot be reused for workers

[`lib/redis.ts`](../lib/redis.ts) sets `commandTimeout: 500` and
`maxRetriesPerRequest: 1`. Both are deliberate and good for a rate limiter — a
dead Redis should cost 0.5s, not a hung request. Both are **fatal** for a BullMQ
worker, whose blocking commands are *supposed* to wait indefinitely; a 500ms
timeout would abort them constantly.

So: a **separate connection factory** for queues. Same Redis URL, or the queue
Redis URL, with different options. Worth a comment in the code so nobody
"helpfully" consolidates them later.

### 3. The worker needs its own process and container

The [`Dockerfile`](../Dockerfile) builds `.next/standalone` and runs
`node server.js`. A worker cannot live inside that — Next.js may run several
instances, route modules are not a place to start long-lived loops, and a worker
has no HTTP surface.

Chosen: a `worker/` entry point, `npm run worker` for local dev, and a second
service in `docker-compose.yml` built from a separate **`worker` target in the
same Dockerfile**. It cannot literally reuse the web image: the standalone
output contains only the Next server and the `node_modules` *it* traced, not the
worker or its dependencies. See [§16](#docker).

### 4. The UI is built for synchronous creation

[`useLinksStore.ts`](../store/useLinksStore.ts) does `addLink(response.data)`
with a fully-formed link, and `fetchLinks()` only runs on mount. With async
creation the store gains a pending link that must later be **replaced** — either
by polling a status endpoint while any link is pending, or via an SSE stream
backed by `QueueEvents`.

---

# Part III — Plan

## 14. Phased build plan

One phase at a time, each independently reviewable and runnable.

### Phase 0 — Foundations ✅ done — see [§16](#16-phase-0--as-built)

- `npm install bullmq`
- Resolve the Redis decision from [§13.1](#1--the-redis-config-is-wrong-for-queues);
  update `docker-compose.yml` and `docker-compose.dev.yml`
- `lib/queue/connection.ts` — worker-safe ioredis factory
- `lib/queue/queues.ts` — queue definitions and shared default job options
- `worker/index.ts` plus `npm run worker`, with graceful shutdown
  (`SIGTERM` → `worker.close()` so in-flight jobs finish)
- **Verify:** a trivial job enqueued from a script is picked up and logged.

### Phase 1 — Link ingestion

- `Link` schema: `status`, `failureReason`, `failureCode`
- `POST /api/links` → create pending, enqueue, return 202
- `worker/processors/linkIngest.ts` — scrape, analyse, update;
  `UnrecoverableError` for permanent `ScrapeError` codes; Gemini limiter
- Status endpoint plus store/UI changes (skeleton card, replace on completion)
- Quota handling decided per [§12.A](#a-link-ingestion--the-main-event)
- **Verify:** good URL, 404 URL, blocked URL, Gemini key removed — each lands in
  the right state with the right UI.

### Phase 2 — Email queue

- `worker/processors/email.ts`
- `issueOtp()` enqueues instead of awaiting `sendMail`
- Idempotency guard so a re-run cannot send a stale code
- **Verify:** register with the worker stopped, start it, confirm the email
  arrives and the code still works.

### Phase 3 — Scheduled maintenance

- `worker/processors/maintenance.ts`
- `upsertJobScheduler` registered at worker boot: a stuck-link reconciler every
  few minutes and an OTP hygiene pass daily
- Stuck `pending` links re-enqueued or failed; expired OTP fields cleared
- **Verify:** create a `pending` link with no job behind it and confirm the
  reconciler picks it up; seed an expired OTP and confirm the fields are cleared.

### Phase 4 — Observability (optional, recommended)

- `GET /api/admin/queues` → `getJobCounts()` per queue
- A panel on the admin dashboard showing waiting / active / failed
- Optionally mount `@bull-board/api` for a full job UI behind the admin guard

## 15. Open decisions

| # | Decision | Options | Status |
| --- | --- | --- | --- |
| 1 | Queue Redis | Dedicated instance vs. reconfigure the existing one | ✅ **dedicated** `redis-queue` (noeviction + AOF) |
| 2 | Progress delivery | Polling a status endpoint vs. SSE via `QueueEvents` | ⏳ undecided |
| 3 | Quota accounting | Consume in producer and refund on permanent failure, vs. consume in worker | ⏳ undecided, leaning producer + refund |
| 4 | Worker deployment | Same image with a different command, vs. a dedicated worker image | ✅ **separate `worker` target** in the same Dockerfile ([§16](#docker)) |
| 5 | Purge unverified accounts | Include in Phase 3, or leave out | ⏳ undecided, out by default |

---

# Part IV — As built

## 16. Phase 0 — as built

Phase 0 adds no user-facing feature. It builds the plumbing every later phase
sits on: a Redis that is safe for queues, connection settings that suit each
role, a worker process, and a production container for it. A diagnostic `ping`
job proves the whole path works.

### Files

| File | Role |
| --- | --- |
| [`lib/queue/connection.ts`](../lib/queue/connection.ts) | Two connection presets: `workerConnection()` and `producerConnection()` |
| [`lib/queue/queues.ts`](../lib/queue/queues.ts) | Queue names, `JobMap` (the type of every job payload), default job options, cached `getQueue()`, typed `enqueue()` with a timeout |
| [`worker/env.ts`](../worker/env.ts) | Loads `.env` / `.env.local` the way `next dev` does (dev only) |
| [`worker/index.ts`](../worker/index.ts) | The worker process: creates Workers, logs lifecycle events, shuts down gracefully |
| [`worker/processors/maintenance.ts`](../worker/processors/maintenance.ts) | First processor. `ping` replies with timings; optional `holdMs` simulates a slow job |
| [`scripts/queue-ping.ts`](../scripts/queue-ping.ts) | Enqueues a ping and waits for the reply through `QueueEvents` |
| [`docker-compose.dev.yml`](../docker-compose.dev.yml) | `redis-queue` on `127.0.0.1:6380`, AOF in a `queue-data` volume |
| [`docker-compose.yml`](../docker-compose.yml) | `redis-queue` (password, `noeviction`, AOF, 256 MB) and `worker` services; `web` now names its build `target` |
| [`Dockerfile`](../Dockerfile) | New `prod-deps`, `worker-build` and `worker` stages; `runner` (web) is still last |
| `package.json` | Scripts `worker`, `build:worker`, `start:worker`, `queue:ping`. Deps `bullmq`, `@next/env`; dev deps `tsx`, `esbuild` |
| `.env.local` *(not committed)* | `QUEUE_REDIS_URL=redis://localhost:6380` |

### Running it locally

```powershell
docker compose -f docker-compose.dev.yml up -d redis-queue
```

```powershell
npm run worker
```

That terminal stays open; the worker restarts when you edit its files. In a
second terminal:

```powershell
npm run queue:ping
```

Expected:

```
enqueued maintenance:ping #5, waiting up to 10s
worker replied: { pong: true, queuedMs: 3, heldMs: 0 }
```

and in the worker's terminal:

```
[worker:maintenance] ping#5 started (attempt 1)
[worker:maintenance] ping#5 completed { pong: true, queuedMs: 3, heldMs: 0 }
```

### How the pieces connect

```
 scripts/queue-ping.ts  (producer)                 worker/index.ts  (consumer)
 ─────────────────────────────────                 ───────────────────────────
 enqueue("maintenance", "ping", {…})               new Worker("maintenance", processMaintenance)
   └─ getQueue() ── producerConnection ──┐                       │
                                          ▼                       │ workerConnection
                              ┌────────────────────────┐          │ (blocking reads)
                              │  redis-queue  :6380    │◀─────────┘
                              │  bull:maintenance:*    │
                              │  …:events  (stream)    │◀── worker appends 'completed'
                              └───────────┬────────────┘
 QueueEvents ── workerConnection ─────────┘  reads the stream; waitUntilFinished() resolves
```

The script and the worker never import each other or share memory. Everything
crosses through Redis, which is the point made in [§2](#2-what-a-job-queue-is).

### Two connection presets, and why

These come from reading BullMQ 6's own `RedisConnection` source, not just its
docs:

- **Pass options, not a client.** Given options, BullMQ constructs its own
  ioredis clients for each `Queue`, `Worker` and `QueueEvents`. Given an
  existing client, it adopts it. That is why `getRedis()` from
  [`lib/redis.ts`](../lib/redis.ts) is never passed in.
- **Blocking connections get `maxRetriesPerRequest: null`, forced.** For a
  `Worker` or `QueueEvents`, BullMQ overrides this setting on clients it builds.
  If you hand it a client that has a retry limit, it **throws**. A blocking read
  has to be allowed to wait and to survive reconnects.
- **The producer fails fast.** `producerConnection()` adds
  `enableOfflineQueue: false`, so if Redis drops after connecting, `add()`
  rejects immediately instead of buffering commands. One gap remains: on a
  cold start BullMQ waits for the first successful connection and keeps waiting
  while ioredis retries. `enqueue()` therefore races `add()` against a 2-second
  timeout. Between the two, an HTTP handler can never hang on a dead queue
  Redis. This matters from Phase 1, when route handlers start enqueueing.
- **v6 accepts `url` directly** (`{ url: "redis://…" }`); older versions needed
  host, port and password as separate fields. v6 can also run on other backends
  (node-redis, Valkey GLIDE, PostgreSQL) through adapters. This project uses the
  default ioredis backend.

BullMQ also checks the eviction policy on connect and prints
`IMPORTANT! Eviction policy is … It should be "noeviction"` if it is wrong. It
stays silent against `redis-queue`. Point it at the rate-limit Redis on 6379
and you will see the warning.

### Typed jobs: `JobMap`

Every job's payload is declared once, in `lib/queue/queues.ts`:

```ts
export interface JobMap {
  maintenance: {
    ping: { sentAt: number; holdMs?: number };
  };
}
```

`enqueue("maintenance", "ping", { sentAt: Date.now() })` is then type-checked
end to end. A misspelt queue or job name, or a wrong field, is a compile
error. A processor narrows on `job.name` and reads `job.data` as
`JobData<"maintenance", "ping">`. Phase 1 adds a `"link-ingest"` entry, and the
compiler then points out every call site that disagrees with it.

The one honest limit: Redis holds JSON, so types are only enforced on the way
**in**. A job enqueued by older code, or by hand with `redis-cli`, can still
reach a processor with a different shape. That is failure mode #8 in
[§10](#10-failure-modes-you-must-plan-for).

### The worker process

- **`import "./env"` comes first.** Imports evaluate in order, and some modules
  read `process.env` the moment they load: `lib/gemini.ts` throws on import
  without its API key. The env file has to be loaded before them. In
  production, `NODE_ENV=production` skips the file loading entirely, because the
  container already has its environment from compose.
- **Lifecycle events are all logged:** `ready`, `active`, `completed`,
  `failed`, `stalled` and `error`. The `error` listener is the only one that is
  *required*. An `EventEmitter` with no `error` listener turns a Redis hiccup
  into an uncaught exception that kills the process.
- **Graceful shutdown.** On `SIGTERM` or `SIGINT`, `worker.close()` stops
  claiming new jobs and waits for active ones, then the process exits. In
  compose, `stop_grace_period: 60s` is how long Docker waits before it gives up
  and sends `SIGKILL`, and `init: true` makes tini PID 1 so the signal actually
  reaches Node.

### Default job options

Set once on each queue, overridable per job:

| Option | Value | Why |
| --- | --- | --- |
| `attempts` | 3 | Ride out transient failures |
| `backoff` | exponential, 2s base | ~2s, ~4s between tries; gives a struggling dependency room |
| `removeOnComplete` | 1 hour, max 1000 | Successes are boring; don't let them fill Redis |
| `removeOnFail` | 7 days | Failures are what you read and replay ([§6](#6-the-job-lifecycle)) |

### Docker

```
deps ──────────┬──▶ build ─────────▶ runner   (web, default target)
               └──▶ worker-build ──┐
prod-deps ─────────────────────────┴▶ worker  (target: worker)
```

- **`worker-build`** bundles `worker/index.ts` with esbuild. Our code and its
  `@/` imports become one 2.4 kB file. Packages from `node_modules` stay
  external and load at runtime. This stage needs no `next build`, so it is
  quick.
- **`prod-deps`** is `npm ci --omit=dev`, so it has no tsx and no esbuild.
- **`worker`** runs as a non-root user. Its files are root-owned, which makes
  them read-only to the process; it never writes to disk.
- `runner` stays the **last** stage, so a plain `docker build .` still
  produces the web image. Compose names both targets explicitly.

### What it looks like inside Redis

From the verification run, `redis-cli --scan --pattern 'bull:maintenance:*'`:

| Key | Type | Holds |
| --- | --- | --- |
| `bull:maintenance:1`, `:2`, … | hash | One job each (fields below) |
| `bull:maintenance:wait` | list | Waiting job ids. Only exists while non-empty, since Redis deletes empty lists |
| `bull:maintenance:completed` / `:failed` | sorted set | Finished job ids, scored by finish time |
| `bull:maintenance:events` | stream | The event log `QueueEvents` reads |
| `bull:maintenance:id` | string | Counter for auto-generated job ids |
| `bull:maintenance:meta` | hash | Queue-level settings |
| `bull:maintenance:stalled-check` | string | When the stall check last ran |

And one job, `HGETALL bull:maintenance:1`:

```
name         ping
data         {"sentAt":1796085725755}
opts         {"removeOnFail":{"age":604800},"removeOnComplete":{"age":3600,"count":1000},"backoff":{...},"attempts":3}
timestamp    1796085725756      ← enqueued
processedOn  1796085725774      ← claimed by a worker
finishedOn   1796085725778      ← done
returnvalue  {"pong":true,"latencyMs":22}   ← processor's return (early run; now queuedMs/heldMs)
ats          1                  ← attempts started
atm          1                  ← attempts made
```

That is the whole "queue": ordinary Redis keys, written atomically by Lua
scripts.

### Verification performed

| # | Test | Where | Result |
| --- | --- | --- | --- |
| 1 | Round trip: enqueue `ping`, worker replies through `QueueEvents` | dev (`npm run worker`) | ✅ completed in 22 ms |
| 2 | Unknown job name `bogus`, with `attempts: 3` | dev | ✅ `failed` after **one** attempt (`UnrecoverableError`); `atm: 1` |
| 3 | Durability: enqueue with no worker running, restart Redis, then start the worker | dev | ✅ job still in `wait` after the Redis restart (AOF); ran as soon as the worker started, having waited ~7.9 s |
| 4 | Production image builds and connects to the password-protected `redis-queue` over the compose network | prod compose, run locally | ✅ `ready`, no eviction warning, tini is PID 1, policy reads `noeviction` |
| 5 | Round trip inside the production container | prod compose | ✅ |
| 6 | Graceful shutdown: an 8 s job in flight, then `docker compose stop worker` | prod compose | ✅ SIGTERM logged, job **finished**, `closed cleanly`; stop took ~7 s, not the 60 s grace period |
| 7 | Hard kill: a 15 s job in flight, then `SIGKILL`, then restart | prod compose | ✅ `job #3 stalled, requeued`, then `attempt 2` completed. ~60 s to recover. **The same job ran twice.** |
| 8 | `tsc --noEmit` on the whole project; eslint on new files; worker bundle | — | ✅ 0 errors |
| 9 | `npm run build` (Next type-checks `worker/` and `scripts/` too, via tsconfig `include`) | — | ✅ builds |

**Not verified:** anything on the droplet. Ctrl+C on the dev worker under
`tsx watch` on Windows was not exercised; graceful shutdown was proven with
`SIGTERM` in Docker.

### Gotchas hit while building this

- **Killing a background `npm run worker` on Windows can orphan the real
  worker.** Stopping the npm/tsx wrapper left the Node child running, and it
  went on quietly processing jobs; it took a test job meant for "no worker
  running". Ctrl+C in an ordinary terminal stops both. The tell is
  `queue.getWorkersCount()` returning more than you expect.
- **Stall recovery takes about two `stalledInterval`s, not one.** See
  [§5](#why-the-lock-exists).
- **`docker compose exec … -w /app` from Git Bash fails** because Git Bash
  rewrites `/app` into a Windows path. Set `MSYS_NO_PATHCONV=1`; PowerShell is
  unaffected.
- **BullMQ resolved to v6.** Older tutorials and AI answers mostly describe v5.
  Everything used here exists in v6, checked against the installed type
  definitions.

### Known limitations

- **The worker image is 924 MB** (web: 329 MB). `prod-deps` installs every
  runtime dependency in `package.json` (Next, React, react-pdf…), although the
  worker uses a handful. Possible fixes later: bundle dependencies into the
  worker file too, or give the worker its own package manifest.
- **Both Redis instances share `REDIS_PASSWORD`.** Fine while neither is
  reachable outside the compose network; split them if that changes.
- **Nothing in the web app produces jobs yet.** `web` has no `QUEUE_REDIS_URL`
  until Phase 1, and the `maintenance` queue only knows `ping` until Phase 3.
- **No alerting on queue depth or a dead worker.** That is Phase 4.

### Try it yourself

Each of these makes one idea from Part I visible. With `redis-queue` and
`npm run worker` running:

1. **The queue outlives the worker ([§2](#2-what-a-job-queue-is)).** Stop the
   worker and run `npm run queue:ping`. It times out, but the job is still
   there: `docker exec dev-redis-queue redis-cli LRANGE bull:maintenance:wait 0 -1`.
   Start the worker and watch it run immediately.
2. **Exactly one worker gets each job ([§3](#3-why-redis-and-what-bullmq-is)).**
   Run `npm run worker` in two terminals, then fire several pings. They split
   the jobs between them, and no job runs on both.
3. **Concurrency ([§5](#concurrency-is-cooperative-not-parallel)).** Run three
   `npm run queue:ping -- 5000` at once. With `concurrency: 1` they finish about
   5 s apart. Set it to 3 in `worker/index.ts` and they finish together.
4. **Read a failure ([§6](#6-the-job-lifecycle)).** The `bogus` job from
   verification is still stored for 7 days:
   `docker exec dev-redis-queue redis-cli ZRANGE bull:maintenance:failed 0 -1`,
   then `HGET bull:maintenance:<id> failedReason`.
5. **A job can run twice ([§5](#why-the-lock-exists)).** Run
   `npm run queue:ping -- 20000`, then kill the worker's `node.exe` in Task
   Manager (a hard kill, so no shutdown code runs). Restart the worker and wait
   about a minute for `stalled, requeued` and `attempt 2`.

---

## Further reading

- [BullMQ documentation](https://docs.bullmq.io/) — the Guide section is genuinely good
- [BullMQ patterns](https://docs.bullmq.io/patterns/adding-bulks) — idempotency, flows, manual completion
- [Redis eviction policies](https://redis.io/docs/latest/develop/reference/eviction/) — why `noeviction` is mandatory here
