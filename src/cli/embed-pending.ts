/**
 * embed-pending — lockfile-protected child that drains unvectorized messages.
 *
 * Spawned detached by the Stop hook (and by ad-hoc CLI invocations / Day-4's
 * backfill orchestrator). The PID-tagged lockfile at ~/.recall/run/embed.lock
 * ensures at most one embed loop runs at a time across the host — keeping
 * exactly one llama-server resident (~1.5 GB) instead of N parallel copies.
 *
 * If the lock is held by a live owner, this process exits 0 silently — the
 * holder drains the queue of ALL sessions (recall/embed-queue.ts), so our
 * session's messages get picked up without contention.
 *
 * The run ends at the first moment nothing waits. Three things make sure that
 * moment comes while agents keep working, and that nobody is left behind:
 *   - Each round reads only the queue. (A round that searched all messages took
 *     a minute at 1M messages, and new ones arrived in every one of them.)
 *   - The T2 scan — an mtimeScan() pass, still under the lock, that ingests any
 *     JSONL the Stop hook missed — runs at most every five minutes. Runs are
 *     short now and every turn starts one; a scan in each would cost more than
 *     the embedding. A Stop hook that knows it missed its turn asks for a scan
 *     at once with `--scan`.
 *   - After the lock is free, one more look at the queue: a child that came
 *     while we were shutting down saw the lock, left, and relied on us.
 *
 * A 5-minute heartbeat keeps the lockfile mtime fresh during long drains, so a
 * competing child doesn't see the lock as stale and start a second llama-server
 * at minute 31+.
 *
 * @module cli/embed-pending
 */
import { mkdirSync, utimesSync } from "node:fs";
import { getDb } from "../db.js";
import { dbPath, runDir } from "../paths.js";
import { embedSessionMessages, embedMessageBatch } from "../recall/message-ingest.js";
import { getUnembeddedMessages } from "../recall/embed-queue.js";
import { disposeEmbedder } from "../recall/embedder.js";
import { tryAcquireEmbedLock, releaseEmbedLock, embedLockPath } from "../recall/embed-lock.js";
import { mtimeScan } from "../recall/mtime-scan.js";
import { isDue, markRun } from "../recall/periodic.js";

const CATCHUP_BATCH_SIZE = 80;
const MAX_CONSECUTIVE_FAILURES = 3;
const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
const T2_SCAN_JOB = "t2_scan";
const T2_SCAN_EVERY_MS = 5 * 60 * 1000;

/**
 * Embed what waits, newest first, until nothing does. Returns false when it
 * gave up instead: the embedder keeps failing (e.g. not downloaded yet).
 */
async function drain(): Promise<boolean> {
  let consecutiveFailures = 0;
  let rounds = 0;
  while (consecutiveFailures < MAX_CONSECUTIVE_FAILURES && rounds++ < 10_000) {
    const batch = getUnembeddedMessages(CATCHUP_BATCH_SIZE);
    if (batch.length === 0) return true;
    try {
      const embedded = await embedMessageBatch(batch);
      consecutiveFailures = embedded === 0 ? consecutiveFailures + 1 : 0;
    } catch {
      consecutiveFailures++;
    }
  }
  return false;
}

/** One tenure of the embed lock, which the caller holds. Returns drain()'s verdict. */
async function runUnderLock(sessionId: string | undefined, scanNow: boolean): Promise<boolean> {
  // Heartbeat: touch the lockfile mtime so a long backfill (>30 min) doesn't
  // look stale to a competing child. unref() so the interval doesn't keep
  // the process alive on its own.
  const heartbeat = setInterval(() => {
    try { utimesSync(embedLockPath(), new Date(), new Date()); } catch { /* ignore */ }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  try {
    // The named session goes first. A throw here (embedder unavailable — the
    // exact cold-install window where catch-up matters most) must NOT skip T2.
    if (sessionId) {
      try { await embedSessionMessages(sessionId); } catch { /* the drain retries it */ }
    }
    let drained = await drain();

    const db = getDb(dbPath());
    if (scanNow || isDue(db, T2_SCAN_JOB, T2_SCAN_EVERY_MS)) {
      const { ingested } = await mtimeScan();
      markRun(db, T2_SCAN_JOB);
      // For what the scan ingested, and what Stop hooks ingested meanwhile.
      if (drained || ingested > 0) drained = await drain();
    }
    return drained;
  } finally {
    clearInterval(heartbeat);
    // Kill llama-server BEFORE releasing the lock so the next embed-pending
    // child doesn't briefly run two servers in parallel (~1.5 GB each).
    // Guard with try/catch — disposeEmbedder throwing must not orphan the lock.
    try { await disposeEmbedder(); } catch { /* ignore */ }
    releaseEmbedLock();
  }
}

(async () => {
  // Ensure runDir() exists — paths.ts doesn't create subdirs, and the lockfile
  // write fails silently with ENOENT if ~/.recall/run/ is missing.
  mkdirSync(runDir(), { recursive: true });
  process.on("exit", releaseEmbedLock);
  // On a signal, kill the llama-server BEFORE releasing the lock and exiting.
  // process.exit() bypasses the finally block, so without this a SIGINT/SIGTERM
  // would orphan the ~1.5 GB resident server.
  const onSignal = async () => {
    try { await disposeEmbedder(); } catch { /* ignore */ }
    releaseEmbedLock();
    process.exit(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const args = process.argv.slice(2);
  const sessionId = args.find(a => !a.startsWith("--")); // optional
  let scanNow = args.includes("--scan");
  while (tryAcquireEmbedLock()) {
    const drained = await runUnderLock(sessionId, scanNow);
    scanNow = false;
    if (!drained || getUnembeddedMessages(1).length === 0) break;
  }
})().catch(() => {
  // A throw that escapes the loop (e.g. a pending-migration fail-closed DB
  // open inside mtimeScan) must not crash a detached background child with an
  // unhandled rejection — exit 0 quietly; the attended migration and the
  // next sweep pick the work back up.
  process.exit(0);
});
