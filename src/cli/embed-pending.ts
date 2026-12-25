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
 *   - The T2 scan — an mtimeScan() pass that ingests any JSONL the Stop hook
 *     missed — runs at most every five minutes, or when a hook that knows it
 *     missed its turn asks for it (recall/scan-request.ts). Runs are short now
 *     and every turn starts one; a scan in each would cost more than the
 *     embedding.
 *   - After the lock is free, one more look at the queue
 *     (recall/embed-tenure.ts).
 *
 * @module cli/embed-pending
 */
import { mkdirSync } from "node:fs";
import { getDb } from "../db.js";
import { dbPath, runDir } from "../paths.js";
import { embedSessionMessages, embedMessageBatch } from "../recall/message-ingest.js";
import { getUnembeddedMessages } from "../recall/embed-queue.js";
import { disposeEmbedder } from "../recall/embedder.js";
import { releaseEmbedLock } from "../recall/embed-lock.js";
import { withEmbedLock } from "../recall/embed-tenure.js";
import { mtimeScan } from "../recall/mtime-scan.js";
import { isDue, markRun } from "../recall/periodic.js";
import { scanRequested, takeScanRequest } from "../recall/scan-request.js";

const CATCHUP_BATCH_SIZE = 80;
const MAX_CONSECUTIVE_FAILURES = 3;
const T2_SCAN_JOB = "t2_scan";
const T2_SCAN_EVERY_MS = 5 * 60 * 1000;

/** T2. Before the embedding, so that a missed turn is found by keyword at once. */
async function scanTranscripts(): Promise<void> {
  const db = getDb(dbPath());
  if (!takeScanRequest() && !isDue(db, T2_SCAN_JOB, T2_SCAN_EVERY_MS)) return;
  await mtimeScan();
  markRun(db, T2_SCAN_JOB);
}

/**
 * Embed what waits, newest first, until nothing does. Returns false when it
 * gave up instead: the embedder or the database keeps failing.
 */
async function drain(): Promise<boolean> {
  let consecutiveFailures = 0;
  let rounds = 0;
  while (consecutiveFailures < MAX_CONSECUTIVE_FAILURES && rounds++ < 10_000) {
    try {
      const batch = getUnembeddedMessages(CATCHUP_BATCH_SIZE);
      if (batch.length === 0) return true;
      const embedded = await embedMessageBatch(batch);
      consecutiveFailures = embedded === 0 ? consecutiveFailures + 1 : 0;
    } catch {
      consecutiveFailures++;
    }
  }
  return false;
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

  const sessionId = process.argv[2]; // optional
  let drained = false;
  await withEmbedLock(async () => {
    // Neither a failed scan nor a failed session may keep the queue waiting.
    try { await scanTranscripts(); } catch { /* the marker stays due */ }
    if (sessionId) {
      try { await embedSessionMessages(sessionId); } catch { /* the drain retries it */ }
    }
    drained = await drain();
  }, () => scanRequested() || (drained && getUnembeddedMessages(1).length > 0));
})().catch(() => {
  // A throw that escapes (e.g. a pending-migration fail-closed DB open) must
  // not crash a detached background child with an unhandled rejection — exit 0
  // quietly; the attended migration and the next run pick the work back up.
  process.exit(0);
});
