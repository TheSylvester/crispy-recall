import { join } from 'node:path';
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

/** Optional local evidence only. Never hold agy's database between reads. */
export function geminiSummary(root: string, id: string): { cwd?: string; parent?: string } {
  try {
    const db = openReadonlyDb(join(root, 'conversation_summaries.db'));
    try {
      db.exec('PRAGMA busy_timeout = 0');
      const row = db.get(
        'SELECT workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?',
        [id],
      );
      const parent = row?.parent_conversation_id;
      return { cwd: firstWorkspace(row?.workspace_uris), parent: typeof parent === 'string' ? parent.trim() || undefined : undefined };
    } finally { db.close(); }
  } catch { return {}; }
}
