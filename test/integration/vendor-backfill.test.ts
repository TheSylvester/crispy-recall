import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, getDb } from '../../src/db.js';
import { dbPath } from '../../src/paths.js';
import { backfillVendors } from '../../src/installer/vendor-backfill.js';
import { listSessions } from '../../src/recall/memory-queries.js';
import {
  insertMessages, insertMessageVectors, searchMessagesFts, searchMessagesSemantic,
} from '../../src/recall/message-store.js';

let home: string;
const db = () => getDb(dbPath());
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'recall-vendor-'));
  vi.stubEnv('RECALL_HOME', home);
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function message(id: string) {
  insertMessages([{
    message_id: id, session_id: id, message_seq: 0, message_text: 'starfruit',
    message_role: 'user', created_at: 100, project_id: null,
  }]);
}

function watermark(path: string, vendor: string) {
  db().run('INSERT INTO ingest_watermark(transcript_path,vendor,last_mtime,last_size) VALUES (?,?,1,1)', [path, vendor]);
}

it('includes restored sessions in vendor-scoped list, FTS and semantic search', () => {
  const q8 = new Int8Array([1, 0]);
  for (const id of ['first', 'second', 'legacy']) {
    message(id);
    insertMessageVectors([{ messageId: id, embeddingQ8: q8, norm: 1, quantScale: 1 }]);
    if (id === 'legacy') continue;
    db().run("INSERT INTO session_provenance(session_id,vendor,kind,updated_at) VALUES (?,'gemini','root',1)", [id]);
  }
  watermark('C:\\Users\\u\\.claude\\projects\\example\\legacy.jsonl', 'claude');
  expect(backfillVendors(db())).toEqual({ inserted: 1, unresolved: 0 });
  expect(backfillVendors(db())).toEqual({ inserted: 0, unresolved: 0 });
  const ids = (rows: { session_id: string }[]) => rows.map(r => r.session_id).sort();
  for (const vendor of ['gemini', 'claude'] as const) {
    const expected = vendor === 'gemini' ? ['first', 'second'] : ['legacy'];
    expect(ids(listSessions(dbPath(), 10, undefined, undefined, undefined, undefined, undefined, vendor))).toEqual(expected);
    expect(ids(searchMessagesFts('starfruit', 10, undefined, undefined, undefined, true, undefined, undefined, undefined, vendor))).toEqual(expected);
    expect(ids(searchMessagesSemantic(q8, 1, 1, { vendor }))).toEqual(expected);
  }
});

it('leaves conflicting paths alone and rolls back the marker with a failed insert', () => {
  const id = '11223344-1234-1234-1234-000000000001';
  message(id);
  watermark(`/sessions/rollout-2026-01-01-${id}.jsonl`, 'codex');
  message('conflict');
  watermark('/projects/x/conflict.jsonl', 'claude');
  watermark('/projects/y/conflict.jsonl', 'claude');
  db().exec("CREATE TRIGGER fail BEFORE INSERT ON session_provenance BEGIN SELECT RAISE(ABORT, 'broken'); END");
  expect(() => backfillVendors(db())).toThrow('broken');
  db().exec('DROP TRIGGER fail');
  expect(backfillVendors(db())).toEqual({ inserted: 1, unresolved: 1 });
  expect(db().all('SELECT session_id, vendor FROM session_provenance')).toEqual([{ session_id: id, vendor: 'codex' }]);
});
