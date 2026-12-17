import { statSync } from 'node:fs';
import type { EvidenceQuery, TranscriptEvidence } from '../../recall/transcript-layout.js';
import { resolve } from 'node:path';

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

export const geminiEvidence = {
  version(file: string): string {
    const path = summaryPath(file);
    // An uncheckpointed insert changes only the WAL.
    return stamp(path) + '/' + stamp(path + '-wal');
  },

  read(file: string, id: string, queryRow: EvidenceQuery): TranscriptEvidence {
    const path = summaryPath(file);
    try {
      if (!statSync(path, { throwIfNoEntry: false })) return { status: 'missing' };
      const row = queryRow(path, query, id);
      if (!row) return { status: 'missing' };
      const parent = row.parent_conversation_id;
      return {
        status: 'found', cwd: firstWorkspace(row.workspace_uris),
        parent: typeof parent === 'string' ? parent.trim() || undefined : undefined,
      };
    } catch { return { status: 'failed' }; }
  },
};
