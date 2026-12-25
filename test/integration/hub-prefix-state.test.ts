/**
 * The hub compares the prefix of an append without a read of the whole mirror
 * (hub/prefix-state.ts). The digest must be the one of the bytes on the disk.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb } from '../../src/db.js';
import { _setTestRoot } from '../../src/paths.js';
import { appendMirrorBytes, appendTarget, mirrorFilePath } from '../../src/hub/mirror.js';
import { PrefixStates } from '../../src/hub/prefix-state.js';
import { startHubServer } from '../../src/hub/server.js';
import { issueHubToken } from '../../src/hub/tokens.js';
import { appendPath, authHeaders, claudeEntry, metaHeader, req } from './helpers/hub-harness.js';

/** Whole reads that the states asked for, by path, and what happens after one. */
const reads = vi.hoisted(() => [] as string[]);
const afterRead = vi.hoisted(() => ({ run() {} }));
vi.mock('../../src/hub/hash.js', async (original) => {
  const hash = await original<typeof import('../../src/hub/hash.js')>();
  const feedPrefix = (...args: Parameters<typeof hash.feedPrefix>) => {
    reads.push(args[1]);
    const ok = hash.feedPrefix(...args);
    afterRead.run();
    return ok;
  };
  return { ...hash, feedPrefix };
});
vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>(), fsyncSync() {} }));
vi.mock('../../src/log.js', () => ({ log() {} }));

const DAY = 24 * 60 * 60 * 1000;
let sandbox: string;
let restore: () => void;
let clock = 1.8e12;

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'recall-hub-prefix-'));
  restore = _setTestRoot(join(sandbox, '.recall'));
  vi.stubEnv('RECALL_REMOTE_ROOT', join(sandbox, 'remote'));
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});
afterAll(() => {
  closeDb();
  restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(sandbox, { recursive: true, force: true });
});
beforeEach(() => { reads.length = 0; });

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
/** The file system's clock is coarse. */
const wait = (): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12); };

interface Push { offset?: number; reset?: boolean; final?: boolean; swap?: () => void }

/** A mirrored transcript and the states of one daemon. */
function mirror(states = new PrefixStates()) {
  const abs = join(sandbox, randomUUID(), 'a.jsonl');
  mkdirSync(join(abs, '..'));
  const size = (): number => { try { return statSync(appendTarget(abs)).size; } catch { return 0; } };
  return {
    abs, size,
    push(text: string | Buffer, { offset, reset = false, final = true, swap = () => {} }: Push = {}) {
      const body = Buffer.from(text as string);
      const at = offset ?? (reset ? 0 : size());
      return states.append(abs, at, body, () => appendMirrorBytes(abs, body, { offset: at, reset, final, now: new Date(clock++), beforeSwap: swap }));
    },
    digest: (length = size()) => states.digest(abs, length),
    /** The digest is right, and this many whole reads were needed for it. */
    expectReads(count: number) {
      reads.length = 0;
      expect(this.digest()).toBe(sha(readFileSync(appendTarget(abs))));
      expect(reads).toHaveLength(count);
    },
  };
}

describe('the digest of a mirror', () => {
  it('needs no read after the appends of the hub, from the first byte on', () => {
    const m = mirror();
    m.push('one\n');
    m.expectReads(0);
    m.push('two\n', { final: false });
    m.push('');
    m.push('three\n');
    m.expectReads(0);
    m.expectReads(0);
  });

  it('needs one read after a restart', () => {
    const m = mirror();
    writeFileSync(m.abs, 'from before\n');
    m.push('not known\n');
    m.expectReads(1);
    m.push('more\n');
    m.expectReads(0);
  });

  it('goes with a rewritten transcript, in parts and when it takes the place of the mirror', () => {
    const m = mirror();
    m.push('old\n');
    m.push('new 1\n', { reset: true, final: false });
    m.expectReads(0);
    m.push('new 2\n', { final: false });
    m.expectReads(0);
    expect(readFileSync(m.abs, 'utf8')).toBe('old\n');
    m.push('new 3\n');
    expect(readFileSync(m.abs, 'utf8')).toBe('new 1\nnew 2\nnew 3\n');
    m.expectReads(0);
    m.push('at once\n', { reset: true });
    m.expectReads(0);
  });

  it('is the one of the asked length, also when that is not the whole file', () => {
    const m = mirror();
    m.push('0123456789');
    expect(m.digest(4)).toBe(sha('0123'));
    m.push('abc');
    m.expectReads(1);
    expect(m.digest(14)).toBeNull();
    m.expectReads(1);
  });

  it('is null when there is no file', () => {
    expect(mirror().digest(3)).toBeNull();
  });
});

describe('the mirror is read again', () => {
  const changes: Record<string, (abs: string) => void> = {
    'other bytes, with the old time': abs => {
      const { atime, mtime } = statSync(abs);
      writeFileSync(abs, 'xyz\n');
      utimesSync(abs, atime, mtime);
    },
    'a cut': abs => truncateSync(abs, 2),
    'more bytes': abs => appendFileSync(abs, 'z\n'),
    'another file of the same size': abs => {
      writeFileSync(`${abs}.other`, 'xyz\n');
      renameSync(`${abs}.other`, abs);
    },
    'a copy after a deletion': abs => {
      copyFileSync(abs, `${abs}.copy`);
      rmSync(abs);
      renameSync(`${abs}.copy`, abs);
    },
  };
  it.each(Object.keys(changes))('after %s, before the check and before the append', (name) => {
    const m = mirror();
    m.push('abc\n');
    wait();
    changes[name]!(m.abs);
    m.expectReads(1);
    m.push('def\n');
    m.expectReads(0);

    const other = mirror();
    other.push('abc\n');
    wait();
    changes[name]!(other.abs);
    other.push('def\n');
    other.expectReads(1);
  });

  it('after an append that failed when the bytes were written', () => {
    const states = new PrefixStates();
    const m = mirror(states);
    m.push('one\n');
    expect(() => states.append(m.abs, 4, Buffer.from('two\n'), () => { appendFileSync(m.abs, 'two\n'); throw new Error('ENOSPC'); })).toThrow('ENOSPC');
    m.expectReads(1);
  });

  it('after an append that was refused', () => {
    const m = mirror();
    m.push('one\n');
    expect(m.push('two\n', { offset: 9 }).ok).toBe(false);
    m.expectReads(1);
    // The satellite did not get the answer and sends the same bytes again.
    m.push('two\n');
    expect(m.push('two\n', { offset: 4 }).ok).toBe(false);
    m.expectReads(1);
  });

  it('when it changed during the read', () => {
    const m = mirror();
    writeFileSync(m.abs, 'one\n');
    wait();
    afterRead.run = () => writeFileSync(m.abs, 'two\n');
    try { m.digest(); } finally { afterRead.run = () => {}; }
    m.expectReads(1);
  });

  it('after an append that is not the one on the disk', () => {
    const states = new PrefixStates();
    const m = mirror(states);
    m.push('one\n');
    states.append(m.abs, 4, Buffer.from('two\n'), () => { appendFileSync(m.abs, 'two\nand three\n'); return { ok: true }; });
    m.expectReads(1);
    states.append(m.abs, 18, Buffer.from('four\n'), () => {
      writeFileSync(`${m.abs}.other`, 'x'.repeat(23));
      renameSync(`${m.abs}.other`, m.abs);
      return { ok: true };
    });
    m.expectReads(1);
  });

  it('when a complete rewritten transcript could not take the place of the mirror', () => {
    const m = mirror();
    m.push('old\n');
    expect(() => m.push('new\n', { reset: true, swap: () => { throw new Error('busy'); } })).toThrow('busy');
    m.expectReads(1);
    expect(m.size()).toBe(4);
  });

  it('once a day, also when the hub appends all the time', () => {
    const m = mirror();
    m.push('one\n');
    clock += DAY - 1000;
    m.push('two\n');
    m.expectReads(0);
    clock += 1000;
    m.expectReads(1);
    clock += DAY - 1;
    m.expectReads(0);
    clock += 1;
    m.expectReads(1);
  });
});

/** mulberry32 */
const random = (seed: number) => (): number => {
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

it('random histories: the digest is always the one of the bytes on the disk', () => {
  const rnd = random(Number(process.env['RECALL_SEED'] ?? 7));
  const int = (n: number): number => Math.floor(rnd() * n);
  const bytes = (max: number): Buffer => Buffer.from(Array.from({ length: int(max) }, () => int(256)));
  let states = new PrefixStates();
  const own = { append: states.append.bind(states), digest: states.digest.bind(states) } as PrefixStates;
  const files = Array.from({ length: 6 }, () => mirror(own));
  let checks = 0;
  for (let i = 0; i < Number(process.env['RECALL_STEPS'] ?? 1200); i++) {
    const m = files[int(files.length)]!;
    const target = appendTarget(m.abs);
    const size = m.size();
    const op = rnd();
    if (rnd() < 0.5 && size > 0) { checks++; expect(m.digest(), `step ${i}`).toBe(sha(readFileSync(target))); }
    if (op < 0.6) m.push(bytes(400), { final: rnd() < 0.7 });
    else if (op < 0.7) m.push(bytes(400), { reset: true, final: rnd() < 0.5 });
    else if (op < 0.75) m.push(bytes(50), { offset: size + 1 + int(9) });
    else if (op < 0.8) { try { m.push(bytes(50), { swap: () => { throw new Error('busy'); } }); } catch { /* the bytes stay */ } }
    else if (op < 0.85) { try { own.append(m.abs, size, bytes(50), () => { appendFileSync(target, 'half'); throw new Error('EIO'); }); } catch { /* the bytes stay */ } }
    else if (op < 0.98 && size > 0) {
      wait();
      if (op < 0.88) truncateSync(target, int(size));
      else if (op < 0.93) { const { atime, mtime } = statSync(target); writeFileSync(target, Buffer.alloc(size, int(256))); utimesSync(target, atime, mtime); }
      else if (op < 0.96) { writeFileSync(`${target}.o`, Buffer.alloc(size, int(256))); renameSync(`${target}.o`, target); }
      else rmSync(target);
    } else if (op < 0.99) clock += DAY / 2;
    else { states = new PrefixStates(); Object.assign(own, { append: states.append.bind(states), digest: states.digest.bind(states) }); }
  }
  expect(checks).toBeGreaterThan(400);
  // Otherwise the histories say nothing about the states.
  expect(reads.length / checks).toBeLessThan(0.5);
}, 300_000);

it('the daemon accepts the right prefix without a read of the mirror, and refuses a wrong one', async () => {
  const token = issueHubToken('sat');
  const h = await startHubServer({ bind: '127.0.0.1', port: 0, sweepMs: null, startupSweep: false, scanLookMs: null, spawnEmbed() {} });
  try {
    const sid = randomUUID();
    const rel = `projects/-w/${sid}.jsonl`;
    const abs = mirrorFilePath('sat', 'claude', rel);
    const line = (n: number): string => claudeEntry(sid, n, `line ${n}`);
    const put = async (offset: number, body: string, meta: Parameters<typeof metaHeader>[0]) => (await req(`http://127.0.0.1:${h.port}`, {
      method: 'PUT', path: appendPath('claude', rel, offset), headers: authHeaders(token, { 'x-recall-meta': metaHeader({ final: true, ...meta }) }), body,
    }));
    let sent = '';
    for (let n = 0; n < 3; n++) {
      const body = line(n);
      expect((await put(sent.length, body, n > 0 ? { prefix: sha(sent) } : {})).status).toBe(200);
      sent += body;
    }
    expect(reads).toEqual([]);

    const refused = await put(sent.length, line(3), { prefix: sha(sent.replace('line 1', 'line 9')) });
    expect([refused.status, refused.json()]).toEqual([409, { size: sent.length, prefixMismatch: true }]);
    expect(readFileSync(abs, 'utf8')).toBe(sent);

    wait();
    writeFileSync(abs, sent.replace('line 1', 'line 9'));
    expect((await put(sent.length, line(3), { prefix: sha(sent) })).status).toBe(409);
    expect(reads).toEqual([abs]);
  } finally { await h.stop(); }
});
