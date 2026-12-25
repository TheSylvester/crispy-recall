/**
 * repair --fts / --vectors / --full tests.
 *
 * `repairFull` reads every transcript again. This verifies:
 *   - a damaged row gets the text of the transcript again and a missing one
 *     comes back, also when the watermark says that the file did not change,
 *   - nothing is deleted: a session whose transcript is gone, unreadable, empty
 *     or shorter than the index stays, and unchanged messages keep their vectors.
 * Plus repairVectors clears embeddings and repairFts leaves FTS healthy.
 *
 * The embedder module is mocked wholesale: `repair --full` runs the embedding
 * backfill for real (short bodies still embed once they have a preceding turn,
 * so the gap is NOT 0 here), and an unmocked run would download the llama
 * binary and the 8-bit model from the network mid-test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

import { repairFull, repairVectors, repairFts, integrityCheck } from '../../src/installer/repair.js';
import { mtimeScan } from '../../src/recall/mtime-scan.js';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { _resetDb, getDb } from '../../src/db.js';
import { availableMemory } from '../../src/recall/available-memory.js';
import { runEmbeddingBackfill } from '../../src/recall/catchup.js';

// The fake embedding model allocates no model memory. Test the pressure gate
// explicitly below, independent of unrelated load on a shared CI runner.
vi.mock('../../src/recall/available-memory.js', () => ({
  availableMemory: vi.fn(() => 8 * 1024 ** 3),
}));

// No network, no llama-server: `repair --full` embeds through this stub.
vi.mock('../../src/recall/embedder.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/recall/embedder.js')>()),
  ensureBinary: async () => '/fake/llama-embedding',
  ensureModel: async () => '/fake/model.gguf',
  disposeEmbedder: async () => {},
  embedBatch: async (texts: string[]) =>
    texts.map((_, i) => Float32Array.from({ length: 768 }, (_v, j) => ((i + j) % 7) / 7 + 0.01)),
}));

let recallHome: string;
let claudeRoot: string;
let restoreRoot: () => void;
let origClaudeConfigDir: string | undefined;
let origCodexHome: string | undefined;
let origRemoteRoot: string | undefined;

function writeFixtureSession(filePath: string, sessionId: string): void {
  const lines: string[] = [];
  for (let i = 0; i < 4; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    lines.push(JSON.stringify({
      type: role,
      uuid: `${sessionId}-msg-${i}`,
      parentUuid: i === 0 ? null : `${sessionId}-msg-${i - 1}`,
      sessionId,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      message: { role, content: `hi ${i}` }, // tiny → gap stays 0
    }));
  }
  writeFileSync(filePath, lines.join('\n') + '\n');
}

function count(sql: string): number {
  return (getDb(dbPath()).get(sql) as { c: number }).c;
}

describe('repair', () => {
  beforeAll(async () => {
    recallHome = join(tmpdir(), `recall-repair-${randomUUID()}`);
    mkdirSync(recallHome, { recursive: true });
    claudeRoot = join(recallHome, 'claude-fake');
    mkdirSync(join(claudeRoot, 'projects', 'proj-a'), { recursive: true });
    restoreRoot = _setTestRoot(recallHome);
    origClaudeConfigDir = process.env['CLAUDE_CONFIG_DIR'];
    origCodexHome = process.env['CODEX_HOME'];
    origRemoteRoot = process.env['RECALL_REMOTE_ROOT'];
    process.env['CLAUDE_CONFIG_DIR'] = claudeRoot;
    process.env['CODEX_HOME'] = join(recallHome, 'codex-empty');
    process.env['RECALL_REMOTE_ROOT'] = join(recallHome, 'remote-empty');
    _resetDb();

    // Seed 3 transcript sessions and index them via the steady-state scan.
    const projectDir = join(claudeRoot, 'projects', 'proj-a');
    for (let i = 0; i < 3; i++) {
      writeFixtureSession(join(projectDir, `fix-sess-${i}.jsonl`), `fix-sess-${i}`);
    }
    await mtimeScan();
  });

  afterAll(() => {
    restoreRoot?.();
    _resetDb();
    if (origClaudeConfigDir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
    else process.env['CLAUDE_CONFIG_DIR'] = origClaudeConfigDir;
    if (origCodexHome === undefined) delete process.env['CODEX_HOME'];
    else process.env['CODEX_HOME'] = origCodexHome;
    if (origRemoteRoot === undefined) delete process.env['RECALL_REMOTE_ROOT'];
    else process.env['RECALL_REMOTE_ROOT'] = origRemoteRoot;
    if (recallHome && existsSync(recallHome)) rmSync(recallHome, { recursive: true, force: true });
  });

  it('retains pending messages without embedding under genuine memory pressure', async () => {
    vi.mocked(availableMemory).mockReturnValue(128 * 1024 ** 2);
    try {
      await runEmbeddingBackfill();
      expect(count('SELECT COUNT(*) AS c FROM messages')).toBe(12);
      expect(count('SELECT COUNT(*) AS c FROM message_vectors')).toBe(0);
    } finally {
      vi.mocked(availableMemory).mockReturnValue(8 * 1024 ** 3);
    }
  });

  it('full repair adds missing messages and corrects damaged ones, also in unchanged files', async () => {
    const d = getDb(dbPath());
    expect(count('SELECT COUNT(*) AS c FROM messages')).toBe(12); // 3 sessions × 4
    await runEmbeddingBackfill();
    const vectors = () => d.all("SELECT rowid, message_id FROM message_vectors WHERE message_id LIKE 'fix-sess-2-%' ORDER BY message_id");
    const untouched = vectors();
    expect(untouched).toHaveLength(3); // the first 'hi 0' is short and has no turn before it
    d.run("UPDATE messages SET message_text = 'damaged' WHERE message_id = 'fix-sess-0-msg-1'");
    d.run("DELETE FROM messages WHERE message_id = 'fix-sess-1-msg-2'");

    expect(await repairFull({ yes: true })).toEqual({ mirrorHosts: [], read: 3, rows: 2, failed: 0 });

    expect(d.all('SELECT message_id, message_seq, message_text FROM messages ORDER BY session_id, message_seq')).toEqual(
      [0, 1, 2].flatMap((s) => [0, 1, 2, 3].map((i) => ({ message_id: `fix-sess-${s}-msg-${i}`, message_seq: i, message_text: `hi ${i}` }))));
    expect(integrityCheck().ftsOk).toBe(true);
    expect(d.get("SELECT COUNT(*) AS n FROM messages_fts WHERE messages_fts MATCH 'damaged'")).toEqual({ n: 0 });
    // The embed pass RAN for the two repaired sessions; the third kept its vectors.
    expect(count('SELECT COUNT(*) AS c FROM message_vectors')).toBe(9);
    expect(vectors()).toEqual(untouched);
  });

  it('full repair deletes nothing that no transcript can give back', async () => {
    const file = (id: string, project = 'proj-a') => join(claudeRoot, 'projects', project, `${id}.jsonl`);
    const ids = ['gone', 'unreadable', 'empty', 'shorter', 'emptied', 'split'];
    for (const id of ids) writeFixtureSession(file(id), id);
    await mtimeScan();
    const d = getDb(dbPath());
    const rows = () => d.all(`SELECT message_id, message_seq, message_text FROM messages
      WHERE session_id IN (${ids.map((id) => `'${id}'`).join()}) ORDER BY message_id`);
    const before = rows();
    expect(before).toHaveLength(24);

    const lines = (id: string) => readFileSync(file(id), 'utf8').trim().split('\n');
    rmSync(file('gone'));
    chmodSync(file('unreadable'), 0);
    const readable = process.platform === 'win32' || process.getuid?.() === 0;
    writeFileSync(file('empty'), '');
    writeFileSync(file('shorter'), lines('shorter').slice(2).join('\n') + '\n');
    writeFileSync(file('emptied'), lines('emptied').map((l) => l.replace('hi 1', '\\u0000')).join('\n') + '\n');
    // Two files with one half each: both correct what is theirs.
    const split = lines('split');
    mkdirSync(join(claudeRoot, 'projects', 'proj-b'), { recursive: true });
    writeFileSync(file('split'), split.slice(0, 2).join('\n') + '\n');
    writeFileSync(file('split', 'proj-b'), split.slice(2).join('\n') + '\n');
    d.run("UPDATE messages SET message_text = 'damaged' WHERE session_id = 'split'");
    const result = await repairFull({ yes: true });

    expect(rows()).toEqual(before);
    expect(result).toMatchObject({ rows: 4, failed: readable ? 0 : 1 });
    expect(integrityCheck().ftsOk).toBe(true);
    for (const id of ids) rmSync(file(id), { force: true });
    rmSync(file('split', 'proj-b'));
  });

  it('full repair does not shift the texts of a Codex transcript that lost its beginning', async () => {
    const sid = randomUUID();
    const dir = join(recallHome, 'codex-empty', 'sessions', '2026', '01', '01');
    const file = join(dir, `rollout-2026-01-01T00-00-00-${sid}.jsonl`);
    const line = (type: string, payload: object) => JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type, payload });
    // An entry that is not indexed, but has a place too: the shorter file seems complete.
    const context = line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] });
    const meta = line('session_meta', { id: sid, cwd: '/tmp' });
    const turns = ['one', 'two', 'three'].map((text) => line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }));
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, [meta, ...turns, context].join('\n') + '\n');
    await mtimeScan();
    const texts = () => getDb(dbPath()).all('SELECT message_text FROM messages WHERE session_id = ? ORDER BY message_seq', [sid]).map((r) => r['message_text']);
    expect(texts()).toEqual(['one', 'two', 'three']);
    writeFileSync(file, [meta, ...turns.slice(1), context].join('\n') + '\n');
    await repairFull({ yes: true });
    expect(texts()).toEqual(['one', 'two', 'three']);
    rmSync(file);
  });

  it('repairVectors clears embeddings without touching messages', () => {
    const msgs = count('SELECT COUNT(*) AS c FROM messages');
    // Attach a vector to an existing message so there is something to clear.
    const mid = (getDb(dbPath()).get('SELECT message_id FROM messages LIMIT 1') as { message_id: string }).message_id;
    getDb(dbPath()).run(
      `INSERT OR REPLACE INTO message_vectors (message_id, embedding_q8, norm, quant_scale) VALUES (?, ?, ?, ?)`,
      [mid, Buffer.from([1, 2, 3]), 1.0, 0.5],
    );
    // The full repair above already vectorized the reingested rows.
    const vectors = count('SELECT COUNT(*) AS c FROM message_vectors');
    expect(vectors).toBeGreaterThanOrEqual(1);

    repairVectors();

    expect(count('SELECT COUNT(*) AS c FROM message_vectors')).toBe(0);
    expect(count('SELECT COUNT(*) AS c FROM messages')).toBe(msgs); // messages untouched
  });

  it('repairFts rebuilds the index and leaves it healthy', () => {
    expect(() => repairFts()).not.toThrow();
    expect(integrityCheck().ftsOk).toBe(true);
  });
});
