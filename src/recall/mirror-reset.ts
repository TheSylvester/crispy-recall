/**
 * Mirror reset — a satellite transcript that was rewritten, not appended to.
 *
 * It is sent again from its start, in several requests. Two rules keep the
 * index right, whichever process reads the mirror, and when:
 *
 *   - The requests go to a file beside the mirror, and the complete file takes
 *     the mirror's place in one step. Nobody ever reads half of it.
 *   - Before that step a mark for the path goes into the database. It names the
 *     new file and the old copies whose messages the index still holds. Only the
 *     transaction that replaces those messages from the new file removes it.
 *
 * @module recall/mirror-reset
 */

import { statSync } from 'node:fs';
import type { RecallDb } from '../db.js';

const PREFIX = 'mirror_reset:';

export interface PendingReset {
  /** Identity of the new file. */
  file: string;
  /** Copies of what the mirror held before, back to the last one that was ingested. */
  old: string[];
}

/** A mirror as one reader found it, before it read the bytes. */
export interface MirrorRead {
  path: string;
  identity: string | null;
  reset: PendingReset | null;
}

/** Where a rewritten transcript is collected. Its name is no transcript's. */
export const incomingPath = (mirror: string): string => `${mirror}.incoming`;

/** Tells one file from another that later has the same path. */
export function fileIdentity(path: string): string | null {
  try { const st = statSync(path, { bigint: true }); return `${st.dev}:${st.ino}`; } catch { return null; }
}

/** Call it before the new file takes the mirror's place. */
export function markReset(d: RecallDb, mirror: string, newFile: string, oldCopy: string | null): void {
  const mark: PendingReset = {
    file: fileIdentity(newFile)!,
    old: [...(pendingReset(d, mirror)?.old ?? []), ...(oldCopy ? [oldCopy] : [])],
  };
  d.run('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)', [PREFIX + mirror, JSON.stringify(mark)]);
}

export function pendingReset(d: RecallDb, mirror: string): PendingReset | null {
  const row = d.get('SELECT value FROM schema_meta WHERE key = ?', [PREFIX + mirror]) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as PendingReset : null;
}

/** Mirrors whose rows are still those of an old copy. */
export function pendingResets(d: RecallDb): Set<string> {
  const rows = d.all('SELECT key FROM schema_meta WHERE key >= ? AND key < ?', [PREFIX, `${PREFIX}\uffff`]) as Array<{ key: string }>;
  return new Set(rows.map(r => r.key.slice(PREFIX.length)));
}

export const readsNewFile = (read: MirrorRead): boolean => read.reset !== null && read.reset.file === read.identity;

/**
 * Inside the write transaction: true when the reader has the new file of a
 * pending reset, and then the mark goes with this transaction. Throws when the
 * mirror is no longer as the reader found it.
 */
export function takeReset(d: RecallDb, read: MirrorRead): boolean {
  if (fileIdentity(read.path) !== read.identity || JSON.stringify(pendingReset(d, read.path)) !== JSON.stringify(read.reset)) {
    throw new Error('the transcript was replaced while it was read');
  }
  if (!readsNewFile(read)) return false;
  d.run('DELETE FROM schema_meta WHERE key = ?', [PREFIX + read.path]);
  return true;
}
