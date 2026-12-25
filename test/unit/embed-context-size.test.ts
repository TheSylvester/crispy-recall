/** The model child gets a context that holds the text, and never a smaller one. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const system = vi.hoisted(() => ({ platform: 'linux' }));
vi.mock('node:os', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:os')>();
  return { ...original, platform: () => system.platform };
});

import { _setTestRoot } from '../../src/paths.js';
import { contextFor, disposeEmbedder, embedBatch, embedBatchOneShot } from '../../src/recall/embedder.js';

/** Stands in for both llama programs: notes its sizes, and answers like them. */
const FAKE = `#!${process.execPath}
const { appendFileSync, existsSync, readdirSync } = require('node:fs');
const { basename, join } = require('node:path');
const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const home = join(__dirname, '..');
appendFileSync(join(home, 'starts'), basename(__filename) + ' ' + ['-c', '-b', '-ub'].map(arg).join(' ') + '\\n');
const vector = Array(768).fill(1);
if (basename(__filename) === 'llama-embedding') {
  if (existsSync(join(home, 'run')) && readdirSync(join(home, 'run')).some(f => f.endsWith('.pid'))) appendFileSync(join(home, 'starts'), 'beside a server\\n');
  if (existsSync(join(home, 'fail-always'))) { console.error('cannot load the model'); process.exit(1); }
  else if (existsSync(join(home, 'hang'))) setInterval(() => {}, 1000);
  else if (existsSync(join(home, 'fail-below')) && Number(arg('-c')) < 8192) process.exit(1);
  else console.log(JSON.stringify(arg('-p').split(arg('--embd-separator')).map(() => vector)));
} else {
  require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', d => body += d).on('end', () => {
      if (req.url === '/health') return res.end('{}');
      if (existsSync(join(home, 'server-fails'))) { res.statusCode = 500; return res.end(); }
      const { input } = JSON.parse(body);
      res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: vector })) }));
    });
  }).listen(arg('--host'));
}
`;

let home: string, restore: () => void;
beforeAll(() => { // one folder for all: the embedder keeps the path of its program
  home = mkdtempSync(join(tmpdir(), 'recall-ctx-')); restore = _setTestRoot(home);
  for (const dir of ['bin', 'models']) mkdirSync(join(home, dir));
  for (const name of ['llama-embedding', 'llama-server']) writeFileSync(join(home, 'bin', name), FAKE, { mode: 0o755 });
  const fd = openSync(join(home, 'models/nomic-embed-text-v1.5.Q8_0.gguf'), 'w'); ftruncateSync(fd, 101_000_000); closeSync(fd);
});
beforeEach(() => { system.platform = 'linux'; for (const f of ['starts', 'hang', 'fail-below', 'fail-always', 'server-fails']) rmSync(join(home, f), { force: true }); });
afterEach(() => disposeEmbedder());
afterAll(() => { restore(); rmSync(home, { recursive: true, force: true }); });

const starts = () => existsSync(join(home, 'starts')) ? readFileSync(join(home, 'starts'), 'utf8').trim().split('\n') : [];
const same = (name: string, size: number) => `llama-${name} ${size} ${size} ${size}`;

it('takes the smallest size that holds the tokens, on Linux only', () => {
  const sizes = [1, 512, 513, 2048, 2049, 8192, 14_019].map(contextFor);
  expect(sizes).toEqual([512, 512, 1024, 2048, 4096, 8192, 8192]);
  for (const other of ['darwin', 'win32']) { system.platform = other; expect(contextFor(1)).toBe(8192); }
});

it.skipIf(process.platform === 'win32')('gives a one-shot child the sum of its texts, start and end marks included', async () => {
  await embedBatchOneShot(['a'.repeat(510)]);
  await embedBatchOneShot(['a'.repeat(511)]);
  await embedBatch(['a'.repeat(300), 'b'.repeat(300), 'c'.repeat(500)]);
  expect(starts()).toEqual([same('embedding', 512), same('embedding', 1024), same('embedding', 2048)]);
});

it.skipIf(process.platform === 'win32')('repeats a failed small child once at the full size for the ingest, never for a search', async () => {
  writeFileSync(join(home, 'fail-below'), '');
  expect(await embedBatch(['x'])).toHaveLength(1);
  expect(starts()).toEqual([same('embedding', 512), same('embedding', 8192)]);
  await expect(embedBatchOneShot(['x'])).rejects.toThrow(/exit 1/);
  expect(starts()).toHaveLength(3);
  writeFileSync(join(home, 'hang'), '');
  rmSync(join(home, 'fail-below'));
  await expect(embedBatchOneShot(['x'], { timeoutMs: 500 })).rejects.toThrow(/SIGKILL/);
});

it.skipIf(process.platform === 'win32')('keeps the texts out of logs and errors when a child fails', async () => {
  writeFileSync(join(home, 'fail-always'), '');
  const written: string[] = [];
  const spies = [vi.spyOn(process.stderr, 'write').mockImplementation((t) => { written.push(String(t)); return true; }),
    vi.spyOn(console, 'error').mockImplementation((...t) => { written.push(t.join(' ')); })];
  const error = await embedBatch(['a private question']).catch((e: Error) => e) as Error;
  spies.forEach(s => s.mockRestore());
  expect(error.message).toBe('llama-embedding failed (exit 1): cannot load the model');
  expect(JSON.stringify([written, error, error.stack, String(error)])).not.toContain('private');
  expect(written.join()).toContain('Repeating at context 8192');
});

it.skipIf(process.platform === 'win32')('starts a server at the full size, for all texts that come later', async () => {
  for (const length of [10, 1000, 9000]) expect(await embedBatch(Array.from({ length: 6 }, () => 'x'.repeat(length)))).toHaveLength(6);
  expect(starts()).toEqual([same('server', 8192)]);
});

// Last: a failed server is not tried again for a minute.
it.skipIf(process.platform === 'win32')('ends a failing server before a child takes over: never two models at once', async () => {
  writeFileSync(join(home, 'server-fails'), '');
  expect(await embedBatch(Array(6).fill('x'))).toHaveLength(6);
  expect(starts()).toEqual([same('server', 8192), same('server', 8192), same('embedding', 512)]);
});
