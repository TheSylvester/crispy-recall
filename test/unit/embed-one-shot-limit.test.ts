/** A model child that hangs must end: embed-pending holds the embed lock while it waits. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const calls = vi.hoisted(() => [] as Array<{ timeout?: number; killSignal?: string }>);
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const run = async (_file: string, _args: string[], options: { timeout?: number }) => {
    calls.push(options);
    return { stdout: JSON.stringify([0, 1].map(() => Array.from({ length: 768 }, () => 1))), stderr: '' };
  };
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: run }) };
});

import { _setTestRoot } from '../../src/paths.js';
import { embedBatch, embedBatchOneShot } from '../../src/recall/embedder.js';

let home: string, restore: () => void;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'recall-one-shot-')); restore = _setTestRoot(home); calls.length = 0;
  for (const dir of ['bin', 'models']) mkdirSync(join(home, dir));
  for (const name of ['llama-embedding', 'llama-embedding.exe', 'llama-server']) writeFileSync(join(home, 'bin', name), '', { mode: 0o755 });
  const fd = openSync(join(home, 'models/nomic-embed-text-v1.5.Q8_0.gguf'), 'w'); ftruncateSync(fd, 101_000_000); closeSync(fd);
});
afterEach(() => { restore(); rmSync(home, { recursive: true, force: true }); });

it('bounds every one-shot child, a longer batch more generously', async () => {
  // The limit counts from the call, so a little of it is gone at the start.
  const expectLimit = (ms: number) => {
    expect(calls.at(-1)!.killSignal).toBe('SIGKILL');
    expect(calls.at(-1)!.timeout).toBeLessThanOrEqual(ms);
    expect(calls.at(-1)!.timeout).toBeGreaterThan(ms - 2_000);
  };
  await embedBatch(['one', 'two']);
  expectLimit(660_000);
  await embedBatchOneShot(['one', 'two'], { timeoutMs: 5_000 });
  expectLimit(5_000);
});
