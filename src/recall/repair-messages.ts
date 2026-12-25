/** Re-read indexed transcripts without deleting sessions, repairing old sequence
 * bases, inherited fork UUIDs and missed tails. Read failures preserve all rows. */
import type { TranscriptVendor } from './transcript-layout.js';
import { getDb } from '../db.js';
import { dbPath } from '../paths.js';
import { ingestSessionMessages } from './message-ingest.js';
import { isUnderRemoteRoot } from './mirror-meta.js';
import { sessionIdFromPath } from './mtime-scan.js';
import { mirrorSweepGuard } from '../hub/sweep.js';

export async function repairMessages(): Promise<{ sessions: number; inserted: number; failed: number }> {
  const d = getDb(dbPath());
  const paths = new Map<string, { sessionId: string; vendor: TranscriptVendor }>();
  for (const row of d.all('SELECT transcript_path, vendor FROM ingest_watermark')) {
    paths.set(row.transcript_path, { sessionId: sessionIdFromPath(row.transcript_path, row.vendor), vendor: row.vendor });
  }
  for (const row of d.all('SELECT session_id, transcript_path, vendor FROM session_provenance WHERE transcript_path IS NOT NULL')) {
    paths.set(row.transcript_path, { sessionId: row.session_id, vendor: row.vendor });
  }
  const result = { sessions: paths.size, inserted: 0, failed: 0 };
  for (const [path, { sessionId, vendor }] of paths) {
    try {
      // Another machine's session with the same id: refused here as on every path.
      if (isUnderRemoteRoot(path) && mirrorSweepGuard(path, vendor) !== null) continue;
      const ingest = await ingestSessionMessages(sessionId, path, vendor);
      if (ingest.error) result.failed++;
      else result.inserted += ingest.chunksCreated;
    } catch { result.failed++; }
  }
  return result;
}
