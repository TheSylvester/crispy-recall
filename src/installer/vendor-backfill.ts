import type { RecallDb } from '../db.js';
import { isTranscriptVendor, sessionIdFromPath, type TranscriptVendor } from '../recall/transcript-layout.js';

const marker = 'vendor_provenance_backfill';

/** Older installs indexed messages before recording provenance. Recover only
 * unambiguous identities, without opening transcripts or reclassifying rows. */
export function backfillVendors(db: RecallDb): { inserted: number; unresolved: number } {
  const result = { inserted: 0, unresolved: 0 };
  if (db.get('SELECT 1 FROM schema_meta WHERE key = ?', [marker])) return result;

  db.exec('BEGIN IMMEDIATE');
  try {
    const missing = db.all(`
      SELECT session_id, MIN(retrieval_class) AS retrieval_class FROM messages
      WHERE session_id NOT IN (SELECT session_id FROM session_provenance)
      GROUP BY session_id
    `);
    const sources = new Map<string, { vendor: TranscriptVendor; path: string } | null>();
    for (const { transcript_path, vendor } of db.all('SELECT transcript_path, vendor FROM ingest_watermark')) {
      if (!isTranscriptVendor(vendor)) continue;
      const path: string = transcript_path.replaceAll('\\', '/');
      const id = sessionIdFromPath(path, vendor);
      if (!id) continue;
      const prior = sources.get(id);
      // Never assign ownership to one host when multiple paths claim the id.
      if (prior === undefined) sources.set(id, { vendor, path });
      else if (!prior || prior.path !== path || prior.vendor !== vendor) sources.set(id, null);
    }
    const insert = db.prepare(`
      INSERT INTO session_provenance (session_id, vendor, kind, transcript_path, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(session_id) DO NOTHING
    `);
    for (const { session_id, retrieval_class } of missing) {
      const source = sources.get(session_id);
      if (!source) { result.unresolved++; continue; }
      const kind = retrieval_class === 'agent' ? 'agent' : 'root';
      const row = insert.run([session_id, source.vendor, kind, source.path, Date.now()]) as { changes: number };
      result.inserted += row.changes;
    }
    db.run("INSERT OR IGNORE INTO schema_meta(key, value) VALUES (?, 'complete')", [marker]);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
