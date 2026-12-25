/**
 * Embed tenure — hold the embed lock for a piece of work, and leave nobody
 * behind when it is over.
 *
 * Every other process that wants to embed exits when it sees the lock and
 * relies on the holder. One that came after the holder's last look at the queue
 * would wait for the next Stop hook, so the holder looks again AFTER it
 * released the lock, and takes it once more if something came.
 *
 * @module recall/embed-tenure
 */

import { utimesSync } from 'node:fs';
import { disposeEmbedder } from './embedder.js';
import { embedLockPath, releaseEmbedLock, tryAcquireEmbedLock } from './embed-lock.js';

const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1000;
/** Bounds one process. The next Stop hook or hub sweep starts another. */
const MAX_TENURES = 10;

/**
 * Run `work` under the embed lock, and again while `moreWork()` is true after
 * the release. Returns false when another process holds the lock.
 */
export async function withEmbedLock(work: () => Promise<void>, moreWork: () => boolean): Promise<boolean> {
  if (!tryAcquireEmbedLock()) return false;
  for (let tenure = 1; ; tenure++) {
    // Heartbeat: touch the lockfile mtime so a long drain (>30 min) doesn't
    // look stale to a competing process. unref() so the interval doesn't keep
    // the process alive on its own.
    const heartbeat = setInterval(() => {
      try { utimesSync(embedLockPath(), new Date(), new Date()); } catch { /* ignore */ }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    try {
      await work();
    } finally {
      clearInterval(heartbeat);
      // Kill llama-server BEFORE releasing the lock so the next holder doesn't
      // briefly run two servers in parallel (~1.5 GB each). Guarded —
      // disposeEmbedder throwing must not orphan the lock.
      try { await disposeEmbedder(); } catch { /* ignore */ }
      releaseEmbedLock();
    }
    if (tenure >= MAX_TENURES || !moreWork() || !tryAcquireEmbedLock()) return true;
  }
}
