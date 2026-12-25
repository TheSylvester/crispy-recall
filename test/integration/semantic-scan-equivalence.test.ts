/**
 * The streamed semantic scan must return exactly what the former
 * load-everything-then-sort scan returned: same rows, order, scores and text.
 * The reference below is that former implementation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { _resetDb, getDb } from '../../src/db.js';
import { STALE_VECTOR_SQL, getEmbedCoverage, getEmbedVersionStats, searchMessagesSemantic } from '../../src/recall/message-store.js';
import { EMBED_VERSION } from '../../src/recall/embed-config.js';

const N = 600;
let home: string;
let restore: (() => void) | undefined;
let seed = 11;
const rnd = (k: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 * k | 0; // high bits: the low ones cycle

function seedDb(): void {
  const d = getDb(dbPath());
  d.exec('BEGIN');
  for (let i = 0; i < N; i++) {
    const id = `m${i}`;
    const sid = `s${i % 20}`;
    d.run(
      `INSERT INTO messages (message_id, session_id, message_seq, message_text, project_id, created_at, message_role, retrieval_class, project_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, sid, i, `é${i} `.repeat(i % 3 ? 20 : 200), `/p/${i % 4}`, 1000 + i, i % 2 ? 'user' : null,
        i % 17 === 0 ? 'agent' : 'hot', i % 5 ? `git:${i % 3}` : null],
    );
  }
  // Vectors arrive in another order than messages, so the rowids differ.
  for (let k = 0; k < N; k++) {
    const i = (k * 7 + 3) % N;
    const id = `m${i}`;
    // Eight distinct vectors → long runs of equal scores across the cut.
    const blob = Buffer.alloc(i % 50 === 0 ? 64 : 768, rnd(8) + 1);
    d.run(
      'INSERT INTO message_vectors (message_id, embedding_q8, norm, quant_scale, embed_version) VALUES (?, ?, ?, 1.0, ?)',
      [id, blob, i % 40 === 0 ? 0 : 100, i % 9 === 0 ? EMBED_VERSION - 1 : EMBED_VERSION],
    );
  }
  // Gaps in the rowids, and a page of 512 that ends inside a run of equal scores.
  d.exec(`DELETE FROM message_vectors WHERE rowid % 37 = 5;
          INSERT OR REPLACE INTO message_vectors SELECT * FROM message_vectors WHERE rowid % 41 = 7;`);
  for (let i = 0; i < 20; i++) {
    d.run('INSERT INTO session_provenance (session_id, vendor, kind, updated_at) VALUES (?, ?, ?, 0)',
      [`s${i}`, i % 2 ? 'codex' : 'claude', 'root']);
  }
  d.exec('COMMIT');
}

function reference(q: Int8Array, limit: number, where: string, params: unknown[], tolerant: boolean) {
  const rows = getDb(dbPath()).all(
    `SELECT mv.message_id, mv.embedding_q8, mv.norm, mv.quant_scale,
            m.session_id, m.message_seq, m.project_id, m.created_at, m.message_role,
            SUBSTR(m.message_text, 1, 401) as raw
     FROM message_vectors mv JOIN messages m ON m.message_id = mv.message_id
     WHERE 1=1 AND m.retrieval_class = 'hot'${where}${tolerant ? '' : ' AND mv.embed_version = ?'}`,
    tolerant ? params : [...params, EMBED_VERSION],
  );
  const scored: Array<{ row: any; score: number }> = [];
  for (const row of rows) {
    if (row.norm === 0 || row.embedding_q8.byteLength !== q.byteLength) continue;
    const v = new Int8Array(row.embedding_q8);
    let dot = 0;
    for (let i = 0; i < q.length; i++) dot += q[i]! * v[i]!;
    scored.push({ row, score: (dot * 0.5 * row.quant_scale) / (2 * row.norm) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ row, score }) => ({
    message_id: row.message_id, session_id: row.session_id, message_seq: row.message_seq,
    project_id: row.project_id, created_at: row.created_at, message_role: row.message_role,
    rank: -score, match_snippet: '',
    message_preview: row.raw.slice(0, 400), truncated: row.raw.length > 400,
  }));
}

beforeEach(() => {
  home = join(tmpdir(), `recall-semantic-eq-${randomUUID()}`);
  mkdirSync(home, { recursive: true });
  restore = _setTestRoot(home);
  seedDb();
});
afterEach(() => {
  _resetDb();
  restore?.();
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
});

describe('streamed semantic scan', () => {
  const cases: Array<[string, object, string, unknown[]]> = [
    ['all projects', {}, '', []],
    ['project key and id', { projectKey: 'git:1', projectId: '/p/2' }, ' AND (m.project_key = ? OR m.project_id = ?)', ['git:1', '/p/2']],
    ['project key', { projectKey: 'git:1' }, ' AND m.project_key = ?', ['git:1']],
    ['project, vendor and dates', { projectId: '/p/3', vendor: 'codex', createdFrom: 1101 },
      ' AND m.project_id = ? AND m.session_id IN (SELECT session_id FROM session_provenance WHERE vendor = ?) AND m.created_at >= ?', ['/p/3', 'codex', 1101]],
    ['project id', { projectId: '/p/3' }, ' AND m.project_id = ?', ['/p/3']],
    ['vendor', { vendor: 'codex' }, ' AND m.session_id IN (SELECT session_id FROM session_provenance WHERE vendor = ?)', ['codex']],
    ['session', { sessionId: 's4' }, ' AND m.session_id = ?', ['s4']],
    ['excluded session', { excludeSessionId: 's4' }, ' AND m.session_id != ?', ['s4']],
    ['dates', { createdFrom: 1101, createdTo: 1401 }, ' AND m.created_at >= ? AND m.created_at <= ?', [1101, 1401]],
  ];
  for (const [name, opts, where, params] of cases) {
    it(`matches the full sort: ${name}`, () => {
      for (const sign of [1, -1]) {
        const q = new Int8Array(768).fill(3 * sign);
        for (const tolerant of [false, true]) {
          for (const limit of [1, 20, 150, 5000]) {
            const got = searchMessagesSemantic(q, 2, 0.5, { ...opts, limit, tolerant });
            expect(got.length).toBeGreaterThan(0);
            expect(got).toEqual(reference(q, limit, where, params, tolerant));
          }
        }
      }
    });
  }

  const isDetail = (sql: string) => sql.includes('message_preview_raw');
  it.each([
    ['between the scan and the details', {}, '', []],
    ['between the scan and the details of a project', { projectId: '/p/3' }, ' AND m.project_id = ?', ['/p/3']],
    ['between two pages of vectors', {}, '', []],
  ])('is not affected by another process that writes %s', (name, opts, where, params) => {
    const d = getDb(dbPath());
    const q = new Int8Array(768).fill(3);
    const before = reference(q, 20, where, params, false);
    const other = new Database(dbPath());
    const prepare = d.prepare.bind(d);
    let writes = 0;
    const deleteAll = () => {
      writes++;
      other.exec("DELETE FROM message_vectors; DELETE FROM messages WHERE retrieval_class = 'hot'");
    };
    const spy = vi.spyOn(d, 'prepare').mockImplementation((sql) => {
      if (!name.includes('pages') && isDetail(sql)) deleteAll();
      const st = prepare(sql);
      if (!name.includes('pages') || !sql.includes('ORDER BY rowid')) return st;
      let pages = 0;
      return { ...st, all: (p) => { if (++pages === 2) deleteAll(); return st.all(p); } };
    });
    try {
      expect(searchMessagesSemantic(q, 2, 0.5, { ...opts, limit: 20 })).toEqual(before);
      expect(writes).toBe(1);
    } finally {
      spy.mockRestore();
      other.close();
    }
    // The snapshot is released: the next search sees the deletes.
    expect(searchMessagesSemantic(q, 2, 0.5, { limit: 20 })).toEqual([]);
  });

  it('returns no rows, and does not throw, when SQLite rolls back by itself', () => {
    const d = getDb(dbPath());
    const q = new Int8Array(768).fill(3);
    const prepare = d.prepare.bind(d);
    const spy = vi.spyOn(d, 'prepare').mockImplementation((sql) => {
      if (isDetail(sql)) {
        d.exec('ROLLBACK');
        throw new Error('out of memory');
      }
      return prepare(sql);
    });
    try {
      expect(searchMessagesSemantic(q, 2, 0.5, { limit: 20 })).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    expect(searchMessagesSemantic(q, 2, 0.5, { limit: 20 })).toEqual(reference(q, 20, '', [], false));
  });

  it('reports the same coverage as the joined statistics', () => {
    const d = getDb(dbPath());
    expect(getEmbedCoverage()).toBeLessThan(1);
    expect(getEmbedCoverage()).toBe(getEmbedVersionStats().coverage);
    d.run('UPDATE message_vectors SET embed_version = ?', [EMBED_VERSION]);
    expect(getEmbedCoverage()).toBe(1);
    // Only an agent row is stale: hot coverage stays 1.
    d.run(`UPDATE message_vectors SET embed_version = 1 WHERE message_id = 'm17'`);
    expect(getEmbedCoverage()).toBe(1);
    // A future version is not the current one either.
    d.run(`UPDATE message_vectors SET embed_version = ${EMBED_VERSION + 1} WHERE message_id = 'm3'`);
    expect(getEmbedCoverage()).toBeLessThan(1);
    expect(getEmbedCoverage()).toBe(getEmbedVersionStats().coverage);
    d.run('DELETE FROM message_vectors');
    expect(getEmbedCoverage()).toBe(1);
  });

  it('asks the small index for old vectors, and no scan of a scope uses that index', () => {
    const d = getDb(dbPath());
    const plan = (sql: string, params: unknown[] = []) => d.all(`EXPLAIN QUERY PLAN ${sql}`, params).map(r => r.detail).join('\n');
    const index = `idx_message_vectors_stale_v${EMBED_VERSION}`;
    expect(plan(STALE_VECTOR_SQL)).toContain(index);
    const scans = () => cases.flatMap(([, , where, params]) => [false, true].map(tolerant => plan(
      `SELECT mv.message_id, mv.embedding_q8 FROM message_vectors mv JOIN messages m ON m.message_id = mv.message_id
       WHERE 1=1 AND m.retrieval_class = 'hot'${where}${tolerant ? '' : ' AND mv.embed_version = ?'}`,
      tolerant ? params : [...params, EMBED_VERSION])));
    const withIndex = scans();
    d.exec(`DROP INDEX ${index}`);
    expect(withIndex).toEqual(scans());
  });
});
