/**
 * The hub compares the prefix of an append without a read of the whole mirror
 * (hub/prefix-state.ts). The digest must be the one of the bytes on the disk.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync,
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
/** Faults and accidents of the disk. `fsync` runs when the hub has written its bytes. */
const disk = vi.hoisted(() => ({ fsync() {}, read(_file: unknown) {}, stat(_file: unknown) {}, fstat() {}, clockStands: false, device: 0n }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  const told = <T>(st: T): T => {
    if (!st || typeof (st as { ctimeNs?: unknown }).ctimeNs !== 'bigint') return st;
    return Object.assign(st, disk.clockStands ? { ctimeNs: 0n } : {}, disk.device ? { dev: disk.device } : {});
  };
  return {
    ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => { disk.stat(args[0]); return told(fs.statSync(...args)); },
    fstatSync: (...args: Parameters<typeof fs.fstatSync>) => { disk.fstat(); return told(fs.fstatSync(...args)); },
    openSync: (...args: Parameters<typeof fs.openSync>) => { if (args[1] === 'r') disk.read(args[0]); return fs.openSync(...args); },
    fsyncSync: () => disk.fsync(),
  };
});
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
/** Until the file system's clock, which is coarse, has gone on. */
function wait(): void {
  const probe = join(sandbox, 'clock');
  const now = (): bigint => { writeFileSync(probe, ''); return statSync(probe, { bigint: true }).ctimeNs; };
  const start = now();
  while (now() === start) { /* some milliseconds */ }
}

interface Push { offset?: number; reset?: boolean; final?: boolean; swap?: (newFile: string) => void }

/** A mirrored transcript and the states of one daemon. */
function mirror() {
  let states = new PrefixStates();
  const abs = join(sandbox, randomUUID(), 'a.jsonl');
  mkdirSync(join(abs, '..'));
  const sizeAt = (path: string): number => { try { return statSync(path).size; } catch { return 0; } };
  const size = (): number => sizeAt(abs);
  return {
    abs, size,
    restart() { states = new PrefixStates(); },
    push(text: string | Buffer, { offset, reset = false, final = true, swap = () => {} }: Push = {}) {
      const body = Buffer.from(text as string);
      const at = offset ?? (reset ? 0 : sizeAt(appendTarget(abs)));
      const r = appendMirrorBytes(abs, body, { offset: at, reset, final, now: new Date(clock++), beforeSwap: swap });
      if (r.ok && r.written) states.appended(r.written, body);
      return r;
    },
    digest: (length = size()) => states.digest(abs, length),
    /** The digest is right, and this many whole reads were needed for it. */
    expectReads(count: number) {
      reads.length = 0;
      expect(this.digest()).toBe(sha(readFileSync(abs)));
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
    rmSync(m.abs);
    m.push('sent again\n');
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

  it('needs one read when a rewritten transcript took the place of the mirror', () => {
    const m = mirror();
    m.push('old\n');
    m.push('new 1\n', { reset: true, final: false });
    m.push('new 2\n', { final: false });
    m.expectReads(0);
    expect(readFileSync(m.abs, 'utf8')).toBe('old\n');
    m.push('new 3\n');
    expect(readFileSync(m.abs, 'utf8')).toBe('new 1\nnew 2\nnew 3\n');
    m.expectReads(1);
    m.push('at once\n', { reset: true });
    m.expectReads(1);
    m.push('more\n');
    m.expectReads(0);
  });

  it('stays right when an append is refused', () => {
    const m = mirror();
    m.push('one\n');
    m.push('two\n');
    expect(m.push('more\n', { offset: 9 }).ok).toBe(false);
    // The satellite did not get the answer and sends the same bytes again.
    expect(m.push('two\n', { offset: 4 }).ok).toBe(false);
    m.expectReads(0);
  });

  it('stays right when a rewritten transcript cannot take the place of the mirror', () => {
    const m = mirror();
    m.push('old\n');
    expect(() => m.push('new\n', { reset: true, swap: () => { throw new Error('busy'); } })).toThrow('busy');
    expect(m.digest()).toBe(sha('old\n'));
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
    const m = mirror();
    m.push('one\n');
    vi.spyOn(disk, 'fsync').mockImplementationOnce(() => { throw new Error('EIO'); });
    expect(() => m.push('two\n')).toThrow('EIO');
    expect(m.size()).toBe(8);
    m.expectReads(1);
  });

  it('after an append whose file somebody else changed at the same time', () => {
    const m = mirror();
    m.push('one\n');
    vi.spyOn(disk, 'fsync').mockImplementationOnce(() => appendFileSync(m.abs, 'three\n'));
    expect(m.push('two\n').ok).toBe(true);
    m.expectReads(1);
  });

  it.each(Object.keys(changes))('after %s, before a rewritten transcript takes the place of the mirror', (name) => {
    const m = mirror();
    m.push('old\n');
    m.push('a', { reset: true, final: false });
    m.push('bc\n', { swap: file => { wait(); changes[name]!(file); } });
    m.expectReads(1);
    m.push('abc\n', { reset: true, swap: file => { wait(); changes[name]!(file); } });
    m.expectReads(1);
  });

  it('after another file of the same size, also when the clock did not go on', () => {
    const m = mirror();
    writeFileSync(m.abs, 'abc\n');
    disk.clockStands = true;
    try {
      m.expectReads(1);
      m.expectReads(0);
      changes['another file of the same size']!(m.abs);
      m.expectReads(1);
      // On another device it can have the same inode.
      writeFileSync(m.abs, 'def\n');
      disk.device = 7n;
      m.expectReads(1);
    } finally { Object.assign(disk, { clockStands: false, device: 0n }); }
  });

  it('when it changed during the read', () => {
    const m = mirror();
    writeFileSync(m.abs, 'one\n');
    wait();
    afterRead.run = () => writeFileSync(m.abs, 'two\n');
    try { m.digest(); } finally { afterRead.run = () => {}; }
    m.expectReads(1);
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
  const files = Array.from({ length: 6 }, () => mirror());
  let checks = 0;
  for (let i = 0; i < Number(process.env['RECALL_STEPS'] ?? 1200); i++) {
    const m = files[int(files.length)]!;
    const target = appendTarget(m.abs);
    const size = existsSync(target) ? statSync(target).size : 0;
    const op = rnd();
    if (rnd() < 0.5 && m.size() > 0) { checks++; expect(m.digest(), `step ${i}`).toBe(sha(readFileSync(m.abs))); }
    if (op < 0.6) m.push(bytes(400), { final: rnd() < 0.7 });
    else if (op < 0.7) m.push(bytes(400), { reset: true, final: rnd() < 0.5 });
    else if (op < 0.75) m.push(bytes(50), { offset: size + 1 + int(9) });
    else if (op < 0.8) { try { m.push(bytes(50), { swap: () => { throw new Error('busy'); } }); } catch { /* the bytes stay */ } }
    else if (op < 0.83) appendFileSync(target, 'half'); // an append that failed
    else if (op < 0.85) { wait(); m.push(bytes(400), { reset: true, swap: file => writeFileSync(file, Buffer.alloc(statSync(file).size, 7)) }); }
    else if (op < 0.98 && size > 0) {
      wait();
      if (op < 0.88) truncateSync(target, int(size));
      else if (op < 0.93) { const { atime, mtime } = statSync(target); writeFileSync(target, Buffer.alloc(size, int(256))); utimesSync(target, atime, mtime); }
      else if (op < 0.96) { writeFileSync(`${target}.o`, Buffer.alloc(size, int(256))); renameSync(`${target}.o`, target); }
      else rmSync(target);
    } else if (op < 0.99) clock += DAY / 2;
    else m.restart();
  }
  expect(checks).toBeGreaterThan(400);
  // Otherwise the histories say nothing about the states.
  expect(reads.length / checks).toBeLessThan(0.5);
}, 300_000);

describe('the daemon', () => {
  let h: Awaited<ReturnType<typeof startHubServer>>;
  let token: string;
  beforeAll(async () => {
    token = issueHubToken('sat');
    h = await startHubServer({ bind: '127.0.0.1', port: 0, sweepMs: null, startupSweep: false, scanLookMs: null, spawnEmbed() {} });
  });
  afterAll(() => h.stop());
  afterEach(() => { disk.clockStands = false; });

  /** A transcript on the satellite, and its pushes: the status, and `!` for a refused prefix. */
  function satellite(rel = `projects/-w/${randomUUID()}.jsonl`) {
    const sid = rel.split('/').at(-1)!.slice(0, -6);
    const put = async (offset: number, body: string, meta: Parameters<typeof metaHeader>[0] = {}): Promise<string> => {
      const headers = authHeaders(token, { 'x-recall-meta': metaHeader({ final: true, ...meta }) });
      const r = await req(`http://127.0.0.1:${h.port}`, { method: 'PUT', path: appendPath('claude', rel, offset), headers, body });
      return `${r.status}${r.json().prefixMismatch ? '!' : ''}`;
    };
    return { rel, abs: mirrorFilePath('sat', 'claude', rel), line: (n: number) => claudeEntry(sid, n, `line ${n}`), put };
  }

  it('accepts the right prefix without a read of the mirror, and refuses a wrong one', async () => {
    const { abs, line, put } = satellite();
    let sent = '';
    for (let n = 0; n < 3; n++) {
      expect(await put(sent.length, line(n), n > 0 ? { prefix: sha(sent) } : {})).toBe('200');
      sent += line(n);
    }
    expect(reads).toEqual([]);

    expect(await put(sent.length, line(3), { prefix: sha(sent.replace('line 1', 'line 9')) })).toBe('409!');
    expect(await put(sent.length + 1, line(3), { prefix: sha(sent) })).toBe('409');
    expect(readFileSync(abs, 'utf8')).toBe(sent);

    wait();
    writeFileSync(abs, sent.replace('line 1', 'line 9'));
    expect(await put(sent.length, line(3), { prefix: sha(sent) })).toBe('409!');
    expect(reads).toEqual([abs]);
  });

  it('compares the bytes of a rewritten transcript that is not complete, not those of the mirror', async () => {
    const { abs, line, put } = satellite();
    const old = line(0);
    const other = old.replaceAll('line', 'LINE');
    await put(0, old);
    expect(await put(0, other, { reset: true, final: false })).toBe('200');
    expect(await put(old.length, line(1), { prefix: sha(old) })).toBe('409!');
    expect(await put(old.length, line(1), { prefix: sha(other) })).toBe('200');
    expect(readFileSync(abs, 'utf8')).toBe(other + line(1));
    expect(reads).toEqual([]);
  });

  it.each(['fsync', 'fstat'] as const)('does not take a rewritten transcript that began again for the one before, also when %s fails and the clock stands', async (call) => {
    const { abs, line, put } = satellite();
    const one = line(1);
    const two = one.replaceAll('1', '2');
    disk.clockStands = true;
    expect(await put(0, one, { reset: true, final: false })).toBe('200');
    // The first fstat is the one before the bytes.
    const fault = vi.spyOn(disk, call);
    if (call === 'fstat') fault.mockImplementationOnce(() => {});
    fault.mockImplementationOnce(() => { throw new Error('EIO'); });
    expect(await put(0, two, { reset: true, final: false })).toBe(call === 'fsync' ? '500' : '200');
    fault.mockRestore();
    expect(readFileSync(appendTarget(abs), 'utf8')).toBe(two);
    expect(await put(one.length, line(3), { prefix: sha(one) })).toBe('409!');
    expect(await put(one.length, line(3), { prefix: sha(two) })).toBe('200');
  });

  it('goes on behind a mirror that it cannot read, but not behind an unfinished rewritten transcript', async () => {
    const { abs, line, put } = satellite();
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, 'old\n');
    const fault = vi.spyOn(disk, 'read').mockImplementation(file => { if (String(file).startsWith(abs)) throw new Error('EIO'); });
    try {
      expect(await put(4, line(1), { prefix: sha('old\n') })).toBe('200');
      await put(0, line(0), { reset: true, final: false });
      expect(await put(line(0).length, line(1), { prefix: sha(line(0)) })).toBe('409!');
    } finally { fault.mockRestore(); }
    expect(await put(line(0).length, line(1), { prefix: sha(line(0)) })).toBe('200');
  });

  it('writes nothing when it cannot learn which file takes the bytes, or its size', async () => {
    const { abs, line, put } = satellite();
    const old = line(0);
    const other = old.replaceAll('line', 'LINE');
    await put(0, old);
    const refuses = async () => {
      expect(await put(0, line(1))).toBe('500');
      expect(await put(old.length, line(1))).toBe('500');
      expect(await put(old.length, line(1), { prefix: sha(old) })).toBe('500');
    };
    const unknown = (path: string) => vi.spyOn(disk, 'stat').mockImplementation(file => { if (file === path) throw new Error('EIO'); });
    let fault = unknown(abs);
    await refuses();
    fault.mockRestore();
    await put(0, other, { reset: true, final: false });
    fault = unknown(`${abs}.incoming`);
    await refuses();
    fault.mockRestore();
    fault = vi.spyOn(disk, 'fstat').mockImplementation(() => { throw new Error('EIO'); }) as never;
    expect(await put(old.length, line(1), { prefix: sha(other) })).toBe('500');
    fault.mockRestore();
    expect([readFileSync(abs, 'utf8'), readFileSync(`${abs}.incoming`, 'utf8')]).toEqual([old, other]);
  });

  it('sees through two paths of one file', async () => {
    const { abs, rel, line, put } = satellite();
    await put(0, line(0));
    const folder = `projects/-other-${randomUUID()}`;
    symlinkSync(join(abs, '..'), mirrorFilePath('sat', 'claude', folder), 'dir');
    const alias = satellite(`${folder}/${rel.split('/').at(-1)}`);
    let sent = line(0);
    for (const s of [alias, { put }, { put }, alias, { put }]) {
      expect(await s.put(sent.length, line(1), { prefix: sha(sent) })).toBe('200');
      sent += line(1);
      expect(await s.put(sent.length, line(1), { prefix: sha(sent.replace('0', '9')) })).toBe('409!');
    }
    expect(readFileSync(abs, 'utf8')).toBe(sent);

    const one = line(1);
    const two = one.replaceAll('1', '2');
    disk.clockStands = true;
    expect(await put(0, one, { reset: true, final: false })).toBe('200');
    expect(await alias.put(0, two, { reset: true, final: false })).toBe('200');
    expect(await put(one.length, line(3), { prefix: sha(one) })).toBe('409!');
  });

  it('writes nothing when the file changed during the comparison', async () => {
    const changed: Array<[(abs: string) => void, string]> = [[abs => appendFileSync(abs, 'Y'), 'aaaY'], [abs => truncateSync(abs, 1), 'a'],
      [abs => { wait(); writeFileSync(abs, 'bbb'); }, 'bbb'], [abs => { writeFileSync(`${abs}.o`, 'bbb'); renameSync(`${abs}.o`, abs); }, 'bbb']];
    for (const [change, left] of changed) {
      const { abs, put } = satellite();
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, 'aaa');
      afterRead.run = () => change(abs);
      try { expect(await put(3, 'X', { prefix: sha('aaa') })).toBe('409'); } finally { afterRead.run = () => {}; }
      expect(readFileSync(abs, 'utf8')).toBe(left);
      expect(await put(left.length, 'X', { prefix: sha('aaa'.slice(0, left.length)) })).toBe(left === 'a' ? '200' : '409!');
    }
  });

  it('answers a manifest also when it cannot learn the state of one of the files', async () => {
    const [bad, good] = [satellite(), satellite()];
    for (const s of [bad, good]) await s.put(0, s.line(0));
    const fault = vi.spyOn(disk, 'stat').mockImplementation(file => { if (file === `${bad.abs}.incoming`) throw new Error('EIO'); });
    const files = [bad, good].map(s => ({ path: s.rel, size: 1000, mtime: 1 }));
    const r = await req(`http://127.0.0.1:${h.port}`, {
      method: 'POST', path: '/v1/push/manifest', headers: authHeaders(token, { 'content-type': 'application/json' }),
      body: JSON.stringify({ vendor: 'claude', full: false, files }),
    });
    fault.mockRestore();
    expect(r.json().files).toEqual([{ path: bad.rel, offset: 0 }, { path: good.rel, offset: good.line(0).length }]);
  });
});
