/**
 * The query sanitizer counts the indexed messages in FTS5's docsize table. That
 * count must equal the number of hot messages after everything that writes them.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { _resetDb, getDb } from '../../src/db.js';
import { repairFts } from '../../src/installer/repair.js';

let home: string, restore: () => void;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'recall-docsize-')); restore = _setTestRoot(home); _resetDb(); });
afterEach(() => { _resetDb(); restore(); rmSync(home, { recursive: true, force: true }); });

const HOT = `SELECT COUNT(*) AS total FROM messages WHERE retrieval_class = 'hot'`;
const insert = (id: number, text: string, cls = 'hot') => getDb(dbPath()).run(
  `INSERT OR IGNORE INTO messages (message_id, session_id, message_seq, message_text, created_at, retrieval_class)
   VALUES (?, ?, ?, ?, ?, ?)`, [`m${id}`, `s${id % 3}`, id, text, id, cls]);

it('counts exactly the hot messages after every kind of write', () => {
  const d = getDb(dbPath());
  const steps: Array<[string, () => void]> = [
    ['insert', () => { for (let i = 0; i < 30; i++) insert(i, `word${i} text`, i % 5 ? 'hot' : 'agent'); }],
    ['ignored insert', () => insert(1, 'other text')],
    ['empty text', () => insert(40, '')],
    ['hot to agent', () => d.run(`UPDATE messages SET retrieval_class = 'agent' WHERE message_id = 'm1'`)],
    ['agent to hot', () => d.run(`UPDATE messages SET retrieval_class = 'hot' WHERE message_id = 'm5'`)],
    ['agent stays agent', () => d.run(`UPDATE messages SET message_text = 'x' WHERE message_id = 'm10'`)],
    ['text', () => d.run(`UPDATE messages SET message_text = 'new' WHERE message_id = 'm2'`)],
    ['other columns', () => d.run(`UPDATE messages SET message_seq = message_seq + 1, project_key = 'k'`)],
    ['rolled-back insert', () => { d.exec('BEGIN'); insert(50, 'gone'); d.exec('ROLLBACK'); }],
    ['deleted session', () => d.run(`DELETE FROM messages WHERE session_id = 's2'`)],
    ['rebuild', () => repairFts()],
  ];
  for (const [name, step] of steps) {
    step();
    const [hot, indexed] = [HOT, 'SELECT COUNT(*) AS total FROM messages_fts_docsize'].map(sql => d.get(sql).total);
    expect(hot, name).toBeGreaterThan(0);
    expect(indexed, name).toBe(hot);
  }
});

it('drops a word at 15 percent of the hot messages and keeps one just below', async () => {
  for (let i = 0; i < 100; i++) insert(i, `${i < 15 ? 'frequent' : 'x'} ${i < 14 ? 'seldom' : 'y'} filler${i}`);
  for (let i = 100; i < 400; i++) insert(i, 'helper text', 'agent'); // must not count
  vi.resetModules(); // the count is cached for a minute
  const { sanitizeFts5Query } = await import('../../src/recall/query-sanitizer.js');
  const paths = await import('../../src/paths.js');
  const restoreFresh = paths._setTestRoot(home);
  try {
    expect(sanitizeFts5Query('frequent seldom filler3')).toBe('"seldom" "filler3"');
  } finally {
    (await import('../../src/db.js'))._resetDb();
    restoreFresh();
  }
});
