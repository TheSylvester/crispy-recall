/**
 * The embed queue must give exactly the messages that the former search over
 * the whole `messages` table gave: none lost, none too many. The reference
 * below is that former search.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { _resetDb, getDb, type RecallDb } from '../../src/db.js';
import {
  deleteSessionMessages, getEmbeddingGapStats, insertMessages, insertMessageVectors, type MessageRecord,
} from '../../src/recall/message-store.js';
import { getUnembeddedMessages } from '../../src/recall/embed-queue.js';
import { MAX_MESSAGE_ATTEMPTS, recordEmbedFailure, resetEmbedRetries } from '../../src/recall/embed-failures.js';
import { EMBED_VERSION, buildEmbedText } from '../../src/recall/embed-config.js';
import { markRun } from '../../src/recall/periodic.js';
import { repairFull, repairVectors } from '../../src/installer/repair.js';

const ALL = 1_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const FULL_CHECK_JOB = `embed_queue_check_v${EMBED_VERSION}`;
const LONG = 'A message that is long enough to earn a vector by its own length alone.';

let home: string;
let restore: () => void;
const db = (): RecallDb => getDb(dbPath());

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'recall-embed-queue-'));
  restore = _setTestRoot(home);
  _resetDb();
});
afterEach(() => {
  vi.useRealTimers();
  resetEmbedRetries();
  _resetDb();
  restore();
  rmSync(home, { recursive: true, force: true });
});

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);

function fullSearch(): Array<{ id: string; text: string }> {
  return db().all(
    `SELECT m.message_id, m.message_text,
       (SELECT p.message_text FROM messages p
         WHERE p.session_id = m.session_id AND p.message_seq < m.message_seq AND p.retrieval_class = 'hot'
         ORDER BY p.message_seq DESC LIMIT 1) AS prev_text
     FROM messages m
     WHERE m.message_text != ''
       AND m.retrieval_class = 'hot'
       AND (LENGTH(m.message_text) >= 50 OR INSTR(m.message_text, char(0)) > 0
            OR EXISTS (SELECT 1 FROM messages p2 WHERE p2.session_id = m.session_id AND p2.message_seq < m.message_seq AND p2.retrieval_class = 'hot'))
       AND NOT EXISTS (SELECT 1 FROM message_vectors mv WHERE mv.message_id = m.message_id AND mv.embed_version = ?)`,
    [EMBED_VERSION],
  ).map(r => ({ id: r.message_id, text: buildEmbedText(r.message_text, r.prev_text) })).sort(byId);
}

const queued = () => getUnembeddedMessages(ALL).map(m => ({ id: m.message_id, text: m.embed_text })).sort(byId);
const queuedIds = () => queued().map(m => m.id);

function message(session: string, seq: number, text: string, extra: Partial<MessageRecord> = {}): MessageRecord {
  return {
    message_id: `${session}-${seq}`, session_id: session, message_seq: seq, message_text: text,
    project_id: null, created_at: 1000 + seq, message_role: 'user', ...extra,
  };
}

const vector = (messageId: string) => ({ messageId, embeddingQ8: new Int8Array(8).fill(1), norm: 1, quantScale: 1 });

/** A vector write as the releases before the queue do it: the queue row stays. */
function writeVectorDirectly(messageId: string, version: number): void {
  db().run('INSERT OR REPLACE INTO message_vectors (message_id, embedding_q8, norm, quant_scale, embed_version) VALUES (?, ?, 1, 1, ?)',
    [messageId, Buffer.alloc(8, 1), version]);
}

const asAgent = (sessionId: string) => ({
  provenance: { sessionId, vendor: 'claude' as const, kind: 'agent' as const, parentSessionId: null, agentDepth: null, agentMeta: null, transcriptPath: null },
});

/** Declare the full check done, so that a hole in the queue cannot hide behind it. */
const withoutFullCheck = () => markRun(db(), FULL_CHECK_JOB);

describe('the queue finds what the full search finds', () => {
  it('after any order of writes', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 * n | 0;
    const texts = ['ok', LONG, 'yes', '\0', `${LONG} ${LONG} ${LONG} ${LONG}`, ' '];
    const pick = () => { const rows = db().all('SELECT message_id FROM messages ORDER BY message_id'); return rows[rnd(rows.length)]?.message_id as string | undefined; };
    const writes: Array<(session: string) => void> = [
      // A turn at any place: at the end, or before turns that are already stored.
      s => insertMessages([message(s, rnd(12), texts[rnd(texts.length)]!, { message_id: `${s}-${rnd(1e9)}` })]),
      s => insertMessages(Array.from({ length: 1 + rnd(5) }, (_, i) => message(s, i * 2, texts[rnd(texts.length)]!))),
      s => insertMessages([message(s, 0, 'ok'), message(s, 1, `${LONG} changed ${rnd(1e9)}`)], { replaceSessionId: s }),
      s => { if (rnd(4) === 0) insertMessages([], asAgent(s)); },
      s => { if (rnd(3) === 0) deleteSessionMessages(s); },
      () => insertMessageVectors(getUnembeddedMessages(1 + rnd(6)).map(m => vector(m.message_id))),
      () => { const id = pick(); if (id) writeVectorDirectly(id, EMBED_VERSION); },
      () => { const id = queuedIds()[0]; if (id) writeVectorDirectly(id, EMBED_VERSION - 1); },
      () => { const id = pick(); if (id) db().run('DELETE FROM message_vectors WHERE message_id = ?', [id]); },
      s => { db().run("UPDATE messages SET retrieval_class = 'hot' WHERE session_id = ?", [s]); },
      () => { if (rnd(40) === 0) repairVectors(); },
    ];
    withoutFullCheck();
    let waited = 0;
    for (let i = 0; i < 1500; i++) {
      writes[rnd(writes.length)]!(`s${rnd(15)}`);
      const expected = fullSearch();
      waited += expected.length;
      if (rnd(3) === 0) expect(queued(), `write ${i}`).toEqual(expected);
    }
    expect(waited).toBeGreaterThan(1500);
  }, 60_000);

  it('when a turn comes before a short first turn that was already passed over', () => {
    withoutFullCheck();
    insertMessages([message('s', 5, 'ok')]);
    expect(queuedIds()).toEqual([]);
    insertMessages([message('s', 2, LONG), message('s', 5, 'ok')]);
    expect(queuedIds()).toEqual(['s-2', 's-5']);
  });

  it('newest first, in batches, until each message had its vector', () => {
    withoutFullCheck();
    insertMessages(Array.from({ length: 25 }, (_, i) => message('s', i, LONG)));
    const seen: string[] = [];
    for (let batch = getUnembeddedMessages(10); batch.length; batch = getUnembeddedMessages(10)) {
      seen.push(...batch.map(m => m.message_id));
      insertMessageVectors(batch.map(m => vector(m.message_id)));
    }
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => `s-${24 - i}`));
    expect(db().get('SELECT COUNT(*) AS n FROM embed_queue').n).toBe(0);
  });

  it('after a full repair', async () => {
    insertMessages([message('s', 0, LONG)]);
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
    vi.stubEnv('CODEX_HOME', join(home, 'codex'));
    try { await repairFull({ yes: true }); } finally { vi.unstubAllEnvs(); }
    expect(db().get('SELECT COUNT(*) AS n FROM embed_queue').n).toBe(0);
  });

  it('does not queue a message for a new project key', () => {
    insertMessages([message('s', 0, LONG)]);
    insertMessageVectors([vector('s-0')]);
    db().run("UPDATE messages SET project_key = 'git:x', project_id = '/x'");
    expect(db().get('SELECT COUNT(*) AS n FROM embed_queue').n).toBe(0);
  });

  it('keeps a message that failed too often, and gives it again after its pause', () => {
    withoutFullCheck();
    insertMessages([message('s', 0, LONG), message('s', 1, LONG)]);
    for (let i = 0; i < MAX_MESSAGE_ATTEMPTS; i++) recordEmbedFailure('s-1', 'backend down');
    expect(queuedIds()).toEqual(['s-0']);
    resetEmbedRetries();
    expect(queuedIds()).toEqual(['s-0', 's-1']);
  });

  it('gives the messages it found when another writer blocks the clean-up', () => {
    withoutFullCheck();
    insertMessages([message('gone', 0, LONG), message('s', 0, LONG)]);
    insertMessages([], asAgent('gone')); // its queue row stays until the next read
    const other = new Database(dbPath());
    try {
      other.exec('BEGIN IMMEDIATE');
      db().exec('PRAGMA busy_timeout = 20');
      expect(queuedIds()).toEqual(['s-0']);
    } finally { other.close(); }
  });

  it('without a scan of messages or vectors', () => {
    insertMessages([message('s', 0, LONG), message('s', 1, 'ok')]);
    withoutFullCheck();
    const d = db();
    const all = d.all;
    const plans: string[] = [];
    d.all = (sql, params) => {
      plans.push(...all(`EXPLAIN QUERY PLAN ${sql}`, params).map(r => r.detail as string));
      return all(sql, params);
    };
    try { expect(getUnembeddedMessages(80)).toHaveLength(2); } finally { d.all = all; }
    expect(plans).toContain('SCAN q USING COVERING INDEX idx_embed_queue_created_at');
    expect(plans.filter(p => /^SCAN (m|mv|p|messages|message_vectors)\b/.test(p))).toEqual([]);
    expect(plans.join('\n')).not.toMatch(/USE TEMP B-TREE FOR ORDER BY\n.*SCAN q/);
  });
});

describe('the full check', () => {
  /** A database as 0.5.2 leaves it: no queue, no triggers, no marker. */
  function removeQueue(): void {
    db().exec(`DROP TRIGGER embed_queue_message_ai; DROP TRIGGER embed_queue_message_au; DROP TRIGGER embed_queue_vector_ad;
               DROP TABLE embed_queue; DELETE FROM schema_meta WHERE key LIKE 'last_run:%'`);
  }

  it('fills the queue of an older database, stale vectors included', () => {
    removeQueue();
    db().exec('BEGIN');
    const insert = db().prepare('INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at, retrieval_class) VALUES (?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 12_000; i++) insert.run([`m${i}`, `s${i % 700}`, i, i % 3 ? LONG : 'ok', i, i % 5 ? 'hot' : 'agent']);
    for (let i = 0; i < 12_000; i += 2) writeVectorDirectly(`m${i}`, i % 14 ? EMBED_VERSION : EMBED_VERSION - 1);
    db().exec('COMMIT');
    _resetDb(); // the next open brings the queue

    const expected = fullSearch();
    expect(expected.length).toBeGreaterThan(5000);
    expect(queued()).toEqual(expected);
    expect(getEmbeddingGapStats().gapCount).toBe(expected.length);
  });

  it('runs once a day and brings back what the queue lost', () => {
    insertMessages([message('s', 0, LONG), message('s', 1, LONG)]);
    withoutFullCheck();
    db().run('DELETE FROM embed_queue');
    writeVectorDirectly('s-1', EMBED_VERSION);
    writeVectorDirectly('s-1', EMBED_VERSION - 1); // an older release over a current vector
    expect(queuedIds()).toEqual([]);

    vi.useFakeTimers({ now: Date.now() + DAY_MS, toFake: ['Date'] });
    expect(queuedIds()).toEqual(['s-0', 's-1']);
  });

  it('runs again when the clock was set back', () => {
    insertMessages([message('s', 0, LONG)]);
    withoutFullCheck();
    db().run('DELETE FROM embed_queue');
    vi.useFakeTimers({ now: Date.now() - DAY_MS, toFake: ['Date'] });
    expect(queuedIds()).toEqual(['s-0']);
  });
});
