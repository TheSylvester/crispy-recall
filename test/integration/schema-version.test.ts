/** A database with a complete schema is opened without the write lock. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { SCHEMA_VERSION, _resetDb, getDb } from '../../src/db.js';
import { handleIntegrity } from '../../src/installer/upgrade-migrate.js';

/** Changed on purpose? Raise SCHEMA_VERSION in src/db.ts, else no existing
 *  database gets the change. Then put the new pair here. */
const KNOWN = { version: 2, schema: 'a1e6dfb457de0db0' };

let home: string, restore: () => void;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'recall-schema-version-')); restore = _setTestRoot(home); _resetDb(); });
afterEach(() => { _resetDb(); restore(); rmSync(home, { recursive: true, force: true }); });

const objects = () => getDb(dbPath()).all('SELECT type, name, sql FROM sqlite_master ORDER BY type, name');

it('has a new number for every change of the schema', () => {
  const text = objects().map(o => `${o.type} ${o.name} ${String(o.sql ?? '').replace(/--.*$/gm, '').replace(/\s+/g, ' ')}`).join('\n');
  expect({ version: SCHEMA_VERSION, schema: createHash('sha256').update(text).digest('hex').slice(0, 16) }).toEqual(KNOWN);
});

it('opens and searches while another process writes for a long time', () => {
  getDb(dbPath()).run("INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES ('m', 's', 0, 'some text', 1)");
  _resetDb();
  const writer = new Database(dbPath());
  try {
    writer.exec('BEGIN IMMEDIATE');
    const start = Date.now();
    expect(getDb(dbPath()).get("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'text'")).toBeTruthy();
    expect(Date.now() - start).toBeLessThan(1_000); // the busy timeout is 5 s
  } finally { writer.close(); }
});

it.each([
  ['an older release', "DELETE FROM schema_meta WHERE key = 'schema_version'"],
  ['a later change by anyone', ''],
])('completes the schema after %s', (_name, sql) => {
  const complete = objects();
  getDb(dbPath()).exec(`DROP TABLE embed_queue; DROP TRIGGER messages_fts_ai; ${sql}`);
  _resetDb();
  expect(objects()).toEqual(complete);
});

it('leaves the mark of a later release that came while it waited for the lock', () => {
  const mark = () => getDb(dbPath()).get("SELECT value FROM schema_meta WHERE key = 'schema_version'").value as string;
  const later = mark().replace(/^\d+/, '99');
  getDb(dbPath()).run("DELETE FROM schema_meta WHERE key = 'schema_version'");
  _resetDb();
  const other = new Database(dbPath());
  const exec = Database.prototype.exec;
  const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql) {
    if (sql === 'BEGIN IMMEDIATE') other.prepare("INSERT OR IGNORE INTO schema_meta VALUES ('schema_version', ?)").run(later);
    return exec.call(this, sql);
  });
  try { expect(mark()).toBe(later); } finally { spy.mockRestore(); other.close(); }
  expect(mark()).toBe(later);
});

it('gets a damaged stem table back from the integrity repair', () => {
  const complete = objects();
  _resetDb();
  const damaged = new Database(dbPath()).unsafeMode();
  damaged.exec("INSERT INTO _stem(t) VALUES ('deploying installer production')");
  damaged.exec("UPDATE _stem_data SET block = x'00000000' WHERE id = (SELECT MIN(id) FROM _stem_data)");
  damaged.close();
  expect(handleIntegrity()).toEqual({ status: 'repaired-stem' });
  expect(objects()).toEqual(complete);
});
