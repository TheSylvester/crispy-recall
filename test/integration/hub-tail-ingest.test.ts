/**
 * The hub reads only the new bytes of a mirrored transcript (recall/resume-point.ts).
 * What it stores must be what a read of the whole file stores.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { copyFileSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { _resetDb, closeDb, getDb } from '../../src/db.js';
import { _setTestRoot, dbPath, logsDir } from '../../src/paths.js';
import { runPushIngest } from '../../src/hub/ingest-queue.js';
import { appendMirrorBytes, mirrorFilePath, writeSidecar } from '../../src/hub/mirror.js';
import { metaToSidecar, type AppendMeta } from '../../src/hub/protocol.js';
import { startHubServer } from '../../src/hub/server.js';
import { issueHubToken } from '../../src/hub/tokens.js';
import { ingestSessionMessages } from '../../src/recall/message-ingest.js';
import { markReset } from '../../src/recall/mirror-reset.js';
import { ResumePoints, checkPoint, type ResumePoint } from '../../src/recall/resume-point.js';
import { appendPath, authHeaders, claudeEntry, metaHeader, req } from './helpers/hub-harness.js';
import { runHistory, type History } from './helpers/hub-history.js';

// The histories append thousands of times, and none of them loses power.
const unreadable = vi.hoisted(() => ({ path: '' }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const statSync = (...args: Parameters<typeof fs.statSync>) => {
    if (args[0] === unreadable.path) throw new Error('EIO');
    return fs.statSync(...args);
  };
  return { ...fs, fsyncSync() {}, statSync };
});
// One warning for each broken line of the histories.
vi.mock('../../src/log.js', () => ({ log() {} }));

let sandbox: string;
let root: string;
let restore: () => void;
const clock = { now: 0 };

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'recall-hub-tail-'));
  root = join(sandbox, '.recall');
  restore = _setTestRoot(root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(sandbox, 'claude'));
  vi.stubEnv('CODEX_HOME', join(sandbox, 'codex'));
  vi.stubEnv('RECALL_REMOTE_ROOT', join(root, 'remote'));
  vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
});

afterAll(() => {
  closeDb();
  restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});

/** An empty index and no mirrors, at the same paths. */
function startOver(): void {
  closeDb();
  _resetDb();
  rmSync(root, { recursive: true, force: true });
  clock.now = 1.8e12;
}
beforeEach(startOver);

describe('random histories', () => {
  // RECALL_HISTORIES=<first>-<last> runs more of them, each with 600 steps.
  const [first, last] = (process.env['RECALL_HISTORIES'] ?? '1-4').split('-').map(Number) as [number, number];
  const steps = process.env['RECALL_HISTORIES'] ? 600 : 250;
  const seeds = Array.from({ length: last - first + 1 }, (_, i) => first + i);

  it.each(seeds)('history %i: the same index after every step', async (seed) => {
    const whole = await runHistory({ seed, steps, clock });
    startOver();
    const tail = await runHistory({ seed, steps, clock, newPoints: () => new ResumePoints() });

    if (process.env['RECALL_HISTORIES']) process.stdout.write(`${seed} messages=${tail.messages} ${JSON.stringify(tail.reads)}\n`);
    expect(firstDifference(whole, tail)).toBeNull();
    expect(whole.reads['tail']).toBeUndefined();
    // Else the test passes because every point was refused.
    expect(tail.reads['tail']! / (tail.reads['tail']! + tail.reads['full']!)).toBeGreaterThan(0.1);
  }, 120_000);
});

function firstDifference(a: History, b: History): { whole: string | undefined; tail: string | undefined } | null {
  const i = a.steps.findIndex((line, n) => line !== b.steps[n]);
  return i < 0 ? null : { whole: a.steps[i], tail: b.steps[i] };
}

// ---------------------------------------------------------------------------
// One test per rule
// ---------------------------------------------------------------------------

const db = () => getDb(dbPath());

/** One transcript that a satellite sends, and the memory of the hub about it. */
function transcript(vendor: 'claude' | 'codex', sid = randomUUID(), folder = '-w') {
  const rel = vendor === 'claude' ? `projects/${folder}/${sid}.jsonl` : `sessions/2026/12/25/rollout-2026-12-25T00-00-00-${sid}.jsonl`;
  const mirror = mirrorFilePath('sat', vendor, rel);
  const points = new ResumePoints();
  let size = 0;
  let read = 0;
  /** Append and ingest. Returns how the mirror was read: `tail`, or the reason of a whole read. */
  const push = async (text: string, meta: AppendMeta = {}, beforeRead?: () => void): Promise<string> => {
    const body = Buffer.from(text);
    if (meta.reset) size = 0;
    const r = points.append(mirror, () => appendMirrorBytes(mirror, body, {
      offset: size, reset: !!meta.reset, final: true, now: new Date(clock.now), beforeSwap: file => markReset(db(), mirror, file),
    }));
    if (!r.ok) throw new Error(r.reason);
    size = r.size;
    beforeRead?.();
    writeSidecar(mirror, metaToSidecar('sat', meta, new Date(clock.now).toISOString()));
    let line = '';
    const outcome = await runPushIngest(
      { host: 'sat', vendor, rel, abs: mirror, mtimeInt: r.mtimeInt, size, meta },
      { spawnEmbed() {}, onRefused() {}, log: l => { line = l; }, resumePoints: points },
    );
    if (outcome !== 'ingested') return outcome;
    const [, mode, bytes, reason] = / mode=(\w+) read=(\d+)(?: reason=([\w-]+))?$/.exec(line)!;
    read = Number(bytes);
    if (mode === 'tail') expect(read).toBeLessThan(size);
    return reason ?? mode!;
  };
  /** Somebody cuts the mirror. */
  const cut = (bytes: number): void => { truncateSync(mirror, bytes); size = bytes; };
  const rows = () => db().all('SELECT message_id AS id, message_seq AS seq, message_text AS text FROM messages WHERE session_id = ? ORDER BY message_seq', [sid]) as Array<{ id: string; seq: number; text: string }>;
  return { sid, mirror, points, push, cut, read: () => read, rows, texts: () => rows().map(r => r.text), say: (i: number, text: string, opts = {}) => claudeEntry(sid, i, text, { cwd: '/w', ...opts }) };
}

const at = (i: number): string => new Date(1.7e12 + i * 1000).toISOString();
const line = (i: number, type: string, payload: object): string => `${JSON.stringify({ timestamp: at(i), type, payload })}\n`;
const item = (i: number, payload: object): string => line(i, 'response_item', payload);
const said = (i: number, text: string): string => item(i, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
const call = (i: number, id: string): string => item(i, { type: 'function_call', call_id: id, name: 'exec_command', arguments: '{}' });
const output = (i: number, id: string): string => item(i, { type: 'function_call_output', call_id: id, output: 'x' });
const turn = (i: number): string => line(i, 'turn_context', { cwd: '/w', model: 'm' });

/** A Codex transcript, and its rows as `<counter in the id>/<seq>/<text>`. */
function codex() {
  const t = transcript('codex');
  const start = line(0, 'session_meta', { id: t.sid, cwd: '/w' }) + turn(1);
  return { ...t, start, short: () => t.rows().map(r => `${r.id.split('-').at(-1)}/${r.seq}/${r.text}`) };
}

describe('a read from a point', () => {
  it('goes on with the order, the ids and the time of the transcript', async () => {
    const t = transcript('claude');
    expect(await t.push(t.say(0, 'a') + t.say(1, 'b'))).toBe('no-point');
    expect(await t.push(t.say(2, 'c'))).toBe('tail');
    const timeless = JSON.parse(t.say(3, 'd')) as Record<string, unknown>;
    delete timeless['timestamp'];
    expect(await t.push(`${JSON.stringify(timeless)}\n`)).toBe('tail');
    expect(t.rows().map(r => [r.seq, r.text])).toEqual([[0, 'a'], [1, 'b'], [2, 'c'], [3, 'd']]);
    const times = db().all('SELECT created_at AS t FROM messages ORDER BY message_seq').map(r => r['t']);
    expect(times[3]).toBe(times[2]);

    const c = codex();
    expect(await c.push(c.start + said(2, 'a') + call(3, 'c1') + output(4, 'c1'))).toBe('no-point');
    expect(await c.push(turn(5) + said(6, 'b'))).toBe('tail');
    expect(c.short()).toEqual(['0/0/a', '3/1/b']);
  });

  it('waits before a tool call that has no output yet', async () => {
    const c = codex();
    await c.push(c.start + said(2, 'a') + call(3, 'c1') + call(4, 'c2') + output(5, 'c1'));
    expect(await c.push(output(6, 'c2') + said(7, 'b'))).toBe('tail');
    expect(c.short()).toEqual(['0/0/a', '5/1/b']);
  });

  it('reads a last line again that had no newline', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a') + t.say(1, 'b').trimEnd());
    expect(t.texts()).toEqual(['a', 'b']);
    const third = t.say(2, 'c');
    expect(await t.push(`\n${third.slice(0, 20)}`)).toBe('tail');
    expect(await t.push(third.slice(20))).toBe('tail');
    expect(t.rows().map(r => [r.seq, r.text])).toEqual([[0, 'a'], [1, 'b'], [2, 'c']]);
  });

  it('knows the ids of a fork, which carry their session', async () => {
    const parent = transcript('claude');
    const fork = transcript('claude');
    await parent.push(parent.say(0, 'a') + parent.say(1, 'b'));
    await fork.push(parent.say(0, 'a') + parent.say(1, 'b') + fork.say(2, 'c'));
    expect(fork.rows()[0]!.id).toBe(`session:${fork.sid}:${parent.rows()[0]!.id}`);
    expect(await fork.push(fork.say(3, 'd'))).toBe('tail');
    expect(fork.texts()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('gives the session the key and the class that a push without a message brings', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a'));
    expect(await t.push('{"type":"summary"}\n', { cwd: '/w', key: 'git:k' })).toBe('tail');
    expect(db().get('SELECT project_key AS k FROM messages')).toEqual({ k: 'git:k' });

    const c = codex();
    await c.push(c.start + said(2, 'a'));
    expect(await c.push(line(3, 'event_msg', {}), { hook: { isSubagent: true, payloadSessionId: randomUUID(), agentId: 'z' } })).toBe('tail');
    expect(db().get('SELECT retrieval_class AS c FROM messages WHERE session_id = ?', [c.sid])).toEqual({ c: 'agent' });
  });
});

describe('the whole mirror is read', () => {
  it('until it has a message and a cwd', async () => {
    const t = transcript('claude');
    expect(await t.push('{"type":"summary"}\n')).toBe('no-point');
    const { cwd: _cwd, ...homeless } = JSON.parse(t.say(0, 'a')) as Record<string, unknown>;
    expect(await t.push(`${JSON.stringify(homeless)}\n`)).toBe('no-point');
    expect(await t.push(t.say(1, 'b'))).toBe('no-point');
    expect(db().all('SELECT project_id AS p FROM messages')).toEqual([{ p: '/w' }, { p: '/w' }]);
    expect(await t.push(t.say(2, 'c'))).toBe('tail');

    // Lines with a cwd but without a message leave no trace of the session.
    const s = transcript('claude');
    const tool = `${JSON.stringify({ ...JSON.parse(s.say(0, '')) as object, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'r' }] } })}\n`;
    expect(await s.push(tool)).toBe('no-point');
    expect(await s.push(tool)).toBe('no-point');
    expect(db().get('SELECT 1 FROM session_provenance WHERE session_id = ?', [s.sid])).toBeUndefined();
    // The only message stands on a line that can still change.
    expect(await s.push(s.say(1, 'a').trimEnd())).toBe('no-point');
    expect(await s.push('\n')).toBe('no-point');
    expect(await s.push(s.say(2, 'b'))).toBe('tail');
  });

  it('after a reset', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a') + t.say(1, 'b'));
    expect(await t.push(t.say(0, 'A') + t.say(1, 'B') + t.say(2, 'C'), { reset: true })).toBe('no-point');
    expect(t.texts()).toEqual(['A', 'B', 'C']);
    expect(await t.push(t.say(3, 'D'))).toBe('tail');

    // A mark for the file that is there: its rows are still to be replaced.
    db().run("INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES ('old', ?, 9, 'old', 1)", [t.sid]);
    markReset(db(), t.mirror, t.mirror);
    expect(await t.push(t.say(4, 'E'))).toBe('reset');
    expect(t.texts()).toEqual(['A', 'B', 'C', 'D', 'E']);
  });

  it('when anybody but the hub changed the file', async () => {
    const start = async () => { const t = transcript('claude'); await t.push(t.say(0, 'a') + t.say(1, 'b')); return t; };
    const others: Record<string, (t: Awaited<ReturnType<typeof start>>) => void> = {
      replaced: t => { copyFileSync(t.mirror, `${t.mirror}.copy`); renameSync(`${t.mirror}.copy`, t.mirror); },
      'rewritten in place': t => writeFileSync(t.mirror, t.say(0, 'a') + t.say(5, 'c')),
      'cut and grown again': t => { truncateSync(t.mirror, t.say(0, 'a').length); writeFileSync(t.mirror, t.say(5, 'c'), { flag: 'a' }); },
    };
    for (const other of Object.values(others)) {
      const change = (t: Awaited<ReturnType<typeof start>>) => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); // the file system's clock is coarse
        other(t);
      };
      // Before the append, and between the append and the read of it.
      const early = await start();
      change(early);
      expect(await early.push(early.say(2, 'd'))).toBe('no-point');
      const late = await start();
      expect(await late.push(late.say(2, 'd'), {}, () => change(late))).toBe('changed');
    }
  });

  it('when somebody cut the mirror and the hub goes on from there', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a') + t.say(1, 'b'));
    t.cut(t.say(0, 'a').length);
    expect(await t.push(t.say(2, 'c') + t.say(3, 'd'))).toBe('no-point');
    expect(t.texts()).toEqual(['a', 'b', 'c', 'd']); // what was stored stays
  });

  it('after an append that failed when the bytes were written', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a'));
    expect(() => t.points.append(t.mirror, () => {
      writeFileSync(t.mirror, t.say(1, 'b'), { flag: 'a' });
      throw new Error('EIO');
    })).toThrow('EIO');
    expect(t.points.take(t.mirror)).toBeUndefined();
  });

  it('after an append whose file state cannot be read, and the append still counts', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a'));
    try {
      expect(t.points.append(t.mirror, () => { unreadable.path = t.mirror; return 'done'; })).toBe('done');
    } finally { unreadable.path = ''; }
    expect(t.points.take(t.mirror)).toBeUndefined();
  });

  it('after a read that no point can describe, and the read still counts', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a'));
    // As text both ids are the same, so the second message is not stored again.
    const deep = `${'{"a":'.repeat(10_000)}1${'}'.repeat(10_000)}`;
    const nested = t.say(3, 'd', { uuid: 'DEEP' }).replace('"DEEP"', deep);
    expect(await t.push(t.say(1, 'b', { uuid: `session:${t.sid}:[object Object]` }) + t.say(2, 'c') + nested)).toBe('tail');
    expect(t.texts()).toEqual(['a', 'c', 'b']); // a repeated id moves its message to the later place
    expect(t.points.take(t.mirror)).toBeUndefined();
  });

  it('when the file is taken for another session', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a'));
    const point = t.points.take(t.mirror)!;
    expect(() => checkPoint(point, t.mirror, t.sid)).not.toThrow();
    expect(() => checkPoint(point, t.mirror, 'other')).toThrow('other-session');
  });

  it('when a call id occurs again', async () => {
    const c = codex();
    await c.push(c.start + said(2, 'a') + call(3, 'c1') + output(4, 'c1'));
    // Read alone, the second call would take the output that belongs to the first.
    expect(await c.push(turn(5) + call(6, 'c1') + output(7, 'c1') + said(8, 'm'))).toBe('call-id');
    expect(c.short()).toEqual(['0/0/a', '4/1/m']);
    await ingestSessionMessages(c.sid, c.mirror, 'codex');
    expect(c.short()).toEqual(['0/0/a', '4/1/m']);
    // Also when reads from a point came between.
    expect(await c.push(turn(9) + said(10, 'n'))).toBe('tail');
    expect(await c.push(call(11, 'c1'))).toBe('call-id');
  });

  it('when a last line without a newline goes on, and is not the output it was', async () => {
    const lines = (c: ReturnType<typeof codex>, b: string) => c.start + said(2, 'a') + call(3, 'c1') + turn(4) + b + output(5, 'c1').trimEnd();
    // The rows were made with the output. The part before the last line has none.
    const c = codex();
    await c.push(lines(c, said(4, 'b')));
    db().run("DELETE FROM messages WHERE message_text = 'b'");
    expect(await c.push(`!\n${said(6, 'd')}`)).toBe('rows');
    expect(c.texts()).toEqual(['a', 'b', 'd']);

    const q = codex();
    await q.push(lines(q, item(4, { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context> e' }] })));
    expect(await q.push(`!\n${said(6, 'd')}`)).toBe('tail');
    expect(q.short()).toEqual(['0/0/a', '3/2/d']);
  });

  it('when an output comes after the turn of its call', async () => {
    const c = codex();
    await c.push(c.start + said(2, 'a') + call(3, 'c1') + turn(4) + said(5, 'b'));
    expect(await c.push(output(6, 'c1') + said(7, 'c'))).toBe('call-id');
    // The message after the call gets a second id, as it did before there were points.
    expect(c.texts()).toEqual(['a', 'b', 'b', 'c']);
  });

  it('when a row is missing, also when a stale one keeps the count right', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a') + t.say(1, 'b'));
    db().run("DELETE FROM messages WHERE message_text = 'a'");
    expect(await t.push(t.say(2, 'c'))).toBe('rows');
    expect(t.texts()).toEqual(['a', 'b', 'c']);
    db().run("DELETE FROM messages WHERE message_text = 'b'");
    db().run("INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES ('stale', ?, 1, 'stale', 1)", [t.sid]);
    expect(await t.push(t.say(3, 'd'))).toBe('rows');
    expect(t.texts()).toContain('b');
  });

  it('when the stored order is an old one', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a') + t.say(1, 'b'));
    db().run('UPDATE messages SET message_seq = message_seq + 5');
    expect(await t.push(t.say(2, 'c'))).toBe('rows');
    expect(t.rows().map(r => r.seq)).toEqual([0, 1, 2]);
  });

  describe('when the ids of two rows can be taken for each other', () => {
    const scoped = (sid: string) => `session:${sid}:x`;
    const meta = (t: ReturnType<typeof transcript>, uuid: string) => t.say(8, '<environment_context> e', { uuid });
    const pair = () => { const one = transcript('claude'); return [one, transcript('claude', one.sid, '-other')] as const; };

    it('an id that is no string', async () => {
      const t = transcript('claude');
      await t.push(`${JSON.stringify({ ...JSON.parse(t.say(0, 'a')) as object, uuid: 1.5 })}\n`);
      expect(await t.push(t.say(1, 'b'))).toBe('rows');
    });

    it('an id in the form of a fork, on a last line that is read again', async () => {
      const t = transcript('claude');
      await t.push(t.say(0, 'a', { uuid: 'x' }) + t.say(1, 'b', { uuid: scoped(t.sid) }).trimEnd());
      expect(await t.push('\n')).toBe('rows');
    });

    it('such an id from a second file, and an omitted entry with it, or the first id again', async () => {
      const [one, two] = pair();
      await one.push(one.say(0, 'a', { uuid: 'x' }));
      await two.push(two.say(1, 'b', { uuid: scoped(one.sid) }));
      expect(await one.push(meta(one, scoped(one.sid)))).toBe('rows');
      await one.push(one.say(0, 'a', { uuid: 'x' }));
      expect(await one.push(one.say(2, 'c'))).toBe('rows');
    });

    it('an id that reads like two rows, or that SQLite cannot hold', async () => {
      // The odd row has the place of the last one it stands for.
      for (const [ids, odd, before] of [[['a', 'b'], 'a\u00000\nb', 1], [['\ud800'], '\ufffd', 0]] as const) {
        const [one, two] = pair();
        await two.push(meta(two, 'old'));
        await one.push(ids.map((uuid, i) => one.say(i, `text ${i}`, { uuid })).join(''));
        await two.push(meta(two, 'new').repeat(before) + two.say(1, 'odd', { uuid: odd }), { reset: true });
        expect(await one.push(one.say(3, 'c'))).toBe('rows');
        expect(one.texts()).toEqual(expect.arrayContaining(['text 0', 'odd', 'c']));
      }
    });
  });

  it('when the rows change before the transaction begins', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a') + t.say(1, 'b'));
    const d = db();
    const exec = d.exec.bind(d);
    const spy = vi.spyOn(d, 'exec').mockImplementation((sql) => {
      if (sql === 'BEGIN IMMEDIATE') { spy.mockRestore(); d.run("DELETE FROM messages WHERE message_text = 'a'"); }
      return exec(sql);
    });
    expect(await t.push(t.say(2, 'c'))).toBe('rows');
    expect(t.texts()).toEqual(['a', 'b', 'c']);
  });

  it('when the session has rows of a second file', async () => {
    const first = transcript('claude');
    const second = transcript('claude', first.sid, '-other');
    await first.push(first.say(0, 'a'));
    await second.push(second.say(1, 'b'));
    expect(await first.push(first.say(2, 'c'))).toBe('rows');
    expect(first.texts().sort()).toEqual(['a', 'b', 'c']);
  });

  it('after a store that failed', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a'));
    const other = new Database(dbPath());
    db().exec('PRAGMA busy_timeout = 0');
    other.exec('BEGIN IMMEDIATE');
    expect(await t.push(t.say(1, 'b'))).toBe('failed');
    other.exec('ROLLBACK');
    other.close();
    expect(await t.push(t.say(2, 'c'))).toBe('no-point');
    expect(t.texts()).toEqual(['a', 'b', 'c']);
  });

  it('once a day', async () => {
    const t = transcript('claude');
    await t.push(t.say(0, 'a'));
    clock.now += 23 * 60 * 60 * 1000;
    expect(await t.push(t.say(1, 'b'))).toBe('tail');
    clock.now += 60 * 60 * 1000;
    expect(await t.push(t.say(2, 'c'))).toBe('old');
    expect(await t.push(t.say(3, 'd'))).toBe('tail');
  });
});

describe('a whole read', () => {
  it('gives all messages before the first time the same one', async () => {
    const file = join(sandbox, 'timeless.jsonl');
    const timeless = (i: number) => { const { timestamp: _t, ...e } = JSON.parse(claudeEntry('s', i, `m${i}`)) as Record<string, unknown>; return `${JSON.stringify(e)}\n`; };
    writeFileSync(file, timeless(0) + timeless(1) + timeless(2));
    const now = vi.mocked(Date.now).getMockImplementation()!;
    vi.mocked(Date.now).mockImplementation(() => clock.now++);
    try { await ingestSessionMessages('s', file, 'claude'); } finally { vi.mocked(Date.now).mockImplementation(now); }
    expect(db().get('SELECT COUNT(*) AS n, COUNT(DISTINCT created_at) AS times FROM messages')).toEqual({ n: 3, times: 1 });
  });

  it('says how much was read, with the part that was refused', async () => {
    const c = codex();
    const first = c.start + said(2, 'a') + call(3, 'c1') + output(4, 'c1');
    await c.push(first);
    await c.push(call(5, 'c1'));
    expect(c.read()).toBe(first.length + 2 * call(5, 'c1').length);
  });
});

describe('ResumePoints', () => {
  it('holds 500 transcripts and lets the least recently used go', () => {
    const points = new ResumePoints();
    const point = (n: number) => ({ offset: n }) as ResumePoint;
    for (let n = 0; n < 500; n++) points.put(`t${n}`, point(n));
    points.put('t0', points.take('t0')!);
    points.put('new', point(500));
    expect(points.take('t1')).toBeUndefined();
    expect([points.take('t0'), points.take('t2'), points.take('new')].map(p => p?.offset)).toEqual([0, 2, 500]);
  });

  it('holds no transcript with 10,000 tool calls', async () => {
    const c = codex();
    const calls = (first: number, n: number) => Array.from({ length: n }, (_, i) => call(3, `c${first + i}`) + output(4, `c${first + i}`)).join('');
    await c.push(c.start + said(2, 'a') + calls(0, 9_999));
    expect(await c.push(calls(9_999, 1))).toBe('tail');
    expect(await c.push(calls(10_000, 1))).toBe('tail');
    expect(c.points.take(c.mirror)).toBeUndefined();
  });
});

describe('the daemon', () => {
  it('reads new bytes only, and a whole mirror that was deleted and sent again', async () => {
    const token = issueHubToken('sat');
    const h = await startHubServer({ bind: '127.0.0.1', port: 0, sweepMs: null, startupSweep: false, scanLookMs: null, spawnEmbed() {} });
    try {
      const t = transcript('claude');
      const rel = `projects/-w/${t.sid}.jsonl`;
      const put = async (offset: number, body: string) => {
        const headers = authHeaders(token, { 'x-recall-meta': metaHeader({ final: true }) });
        expect((await req(`http://127.0.0.1:${h.port}`, { method: 'PUT', path: appendPath('claude', rel, offset), headers, body })).status).toBe(200);
        await h.queue.idle(5_000);
        return readFileSync(join(logsDir(), 'hub.log'), 'utf8').trimEnd().split('\n').filter(l => l.includes('push-ingested')).at(-1)!;
      };
      const first = t.say(0, 'a');
      expect(await put(0, first)).toMatch(new RegExp(` mode=full read=${first.length} reason=no-point$`));
      const second = t.say(1, 'b');
      expect(await put(first.length, second)).toMatch(new RegExp(` rows=1 mode=tail read=${second.length}$`));

      rmSync(t.mirror);
      const again = t.say(5, 'other') + t.say(6, 'transcript') + t.say(7, 'here');
      expect(await put(0, again)).toMatch(/ rows=3 mode=full .*reason=no-point$/);
      expect(t.texts()).toEqual(['a', 'b', 'other', 'transcript', 'here']);
    } finally { await h.stop(); }
  });
});
