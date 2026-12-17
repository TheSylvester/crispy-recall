import { statSync } from 'node:fs';
import type { TranscriptEvidence } from '../../recall/transcript-layout.js';
import { resolve } from 'node:path';
import { openReadonlyDb } from '../../db.js';

function firstWorkspace(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const uris = JSON.parse(value);
    if (!Array.isArray(uris) || typeof uris[0] !== 'string') return;
    const url = new URL(uris[0]);
    if (url.protocol !== 'file:') return;
    const path = decodeURIComponent(url.pathname);
    return url.host ? `//${url.host}${path}` : path.replace(/^\/([A-Za-z]:\/)/, '$1');
  } catch { return; }
}

// Resolve from this transcript's tree, including explicit scan roots.
const summaryPath = (file: string) => resolve(file, '../../../../../conversation_summaries.db');

function stamp(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.mtimeMs}:${stat.size}` : '-';
}

const query = 'SELECT workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?';

/** Satellites stage no native addon. Use built-in SQLite where available,
 * falling back to the Stop payload alone on older runtimes. */
function satelliteRow(path: string, id: string) {
  const sqlite = process.getBuiltinModule?.('node:sqlite') as {
    DatabaseSync: new (file: string, opts: { readOnly: true }) => {
      prepare(sql: string): { get(id: string): Record<string, unknown> | undefined };
      close(): void;
    };
  } | undefined;
  if (!sqlite) return;
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try { return db.prepare(query).get(id); } finally { db.close(); }
}

function localRow(path: string, id: string) {
  const db = openReadonlyDb(path);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    return db.get(query, [id]);
  } finally { db.close(); }
}

export const geminiEvidence = {
  version(file: string): string {
    const path = summaryPath(file);
    // An uncheckpointed insert changes only the WAL.
    return stamp(path) + '/' + stamp(path + '-wal');
  },

  read(file: string, id: string, satellite = false): TranscriptEvidence {
    const path = summaryPath(file);
    try {
      if (!statSync(path, { throwIfNoEntry: false })) return { status: 'missing' };
      const row = satellite ? satelliteRow(path, id) : localRow(path, id);
      if (!row) return { status: 'missing' };
      const parent = row.parent_conversation_id;
      return {
        status: 'found', cwd: firstWorkspace(row.workspace_uris),
        parent: typeof parent === 'string' ? parent.trim() || undefined : undefined,
      };
    } catch { return { status: 'failed' }; }
  },
};
