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
const { appendFileSync, existsSync } = require('node:fs');
const { basename, join } = require('node:path');
const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1];
const home = join(__dirname, '..');
appendFileSync(join(home, 'starts'), basename(__filename) + ' ' + ['-c', '-b', '-ub'].map(arg).join(' ') + '\\n');
const vector = Array(768).fill(1);
if (basename(__filename) === 'llama-embedding') {
  if (existsSync(join(home, 'hang'))) setInterval(() => {}, 1000);
  else if (existsSync(join(home, 'fail-below')) && Number(arg('-c')) < 8192) process.exit(1);
  else console.log(JSON.stringify(arg('-p').split(arg('--embd-separator')).map(() => vector)));
} else {
  require('node:http').createServer((req, res) => {
    let body = '';
    req.on('data', d => body += d).on('end', () => {
      if (req.url === '/health') return res.end('{}');
      const { input } = JSON.parse(body);
      if (input.some(t => t.startsWith('long:') && Number(arg('-c')) < 8192)) { res.statusCode = 500; return res.end(); }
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
beforeEach(() => { system.platform = 'linux'; for (const f of ['starts', 'hang', 'fail-below']) rmSync(join(home, f), { force: true }); });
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

it.skipIf(process.platform === 'win32')('repeats a failed small child once at the full size, but not after the time limit', async () => {
  writeFileSync(join(home, 'fail-below'), '');
  expect(await embedBatchOneShot(['x'])).toHaveLength(1);
  expect(starts()).toEqual([same('embedding', 512), same('embedding', 8192)]);
  writeFileSync(join(home, 'hang'), '');
  await expect(embedBatchOneShot(['x'], { timeoutMs: 500 })).rejects.toThrow();
  expect(starts()).toHaveLength(3);
});

it.skipIf(process.platform === 'win32')('sizes the server to its longest text and restarts it at the full size once', async () => {
  const batch = (length: number) => embedBatch(Array.from({ length: 6 }, (_, i) => 'x'.repeat(i ? 10 : length)));
  for (const length of [1000, 1022, 1023, 3000, 9000]) expect(await batch(length)).toHaveLength(6);
  expect(starts()).toEqual([same('server', 1024), same('server', 8192)]);
});

it.skipIf(process.platform === 'win32')('answers a server error with the full size, not with a shorter text', async () => {
  expect(await embedBatch(['long:', '1', '2', '3', '4', '5'])).toHaveLength(6);
  expect(starts()).toEqual([same('server', 512), same('server', 8192)]);
});
