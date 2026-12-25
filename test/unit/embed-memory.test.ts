/** On the processor alone, a text waits until the free memory holds it. */
import { beforeEach, expect, it, vi } from 'vitest';

const GB = 1024 ** 3;
const at = vi.hoisted(() => ({ platform: 'linux', total: 16 * 1024 ** 3, free: 0, gpu: false }));
vi.mock('node:os', async (importOriginal) => ({ ...await importOriginal<typeof import('node:os')>(), platform: () => at.platform, totalmem: () => at.total }));
vi.mock('../../src/recall/available-memory.js', () => ({ availableMemory: () => at.free }));
vi.mock('../../src/recall/embedder.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/recall/embedder.js')>(),
  usesGpu: () => at.gpu,
}));

import { MemoryWait, memoryFor, selectFitting, tokenBudget } from '../../src/recall/embed-memory.js';

const message = (id: string, chars: number) => ({ message_id: id, session_id: 's', message_text: '', embed_text: 'x'.repeat(chars) });
const ids = (ms: Array<{ message_id: string }>) => ms.map(m => m.message_id).join('');
const mixed = [message('a', 300), message('L', 14_000), message('b', 300)];
beforeEach(() => Object.assign(at, { platform: 'linux', total: 16 * GB, free: 3.4 * GB, gpu: false }));

it('covers the measured peak of the model at each size, with the reserve on top', () => {
  // [tokens, peak in MB]: the child at the full context with a short text, the server with longer ones, the child with the longest.
  for (const [tokens, peakMb] of [[52, 651], [402, 653], [2002, 896], [4000, 1_472], [8002, 4_469]] as const) {
    const need = memoryFor(tokens) - 0.16 * 16 * GB;
    expect(need).toBeGreaterThan(peakMb * 1e6);
    expect(need).toBeLessThan(peakMb * 1e6 * 1.2);
  }
  expect(memoryFor(100_000)).toBe(memoryFor(8192));
});
it('takes the short messages and leaves the long one, until the memory is there', () => {
  expect(ids(selectFitting(mixed, tokenBudget()))).toBe('ab');
  at.free = 7.2 * GB;
  expect(ids(selectFitting(mixed, tokenBudget()))).toBe('aLb');
});
it('takes nothing when only the reserve is left', () => {
  at.free = 2.9 * GB;
  expect(selectFitting(mixed, tokenBudget())).toEqual([]);
});
it('counts the messages of one batch together', () => {
  at.free = memoryFor(4096);
  const many = Array.from({ length: 80 }, (_, i) => message(String(i), 1000));
  expect(selectFitting(many, tokenBudget())).toHaveLength(4);
});
it('guards a small machine too, with a smaller reserve, and never lets in what is larger than the free memory', () => {
  at.total = 5.8 * GB;
  at.free = 3.7 * GB;
  expect(ids(selectFitting(mixed, tokenBudget()))).toBe('ab');
  at.total = 7.7 * GB;
  at.free = 2.1 * GB;
  expect(ids(selectFitting(mixed, tokenBudget()))).toBe('ab');
  at.free = 5.8 * GB;
  expect(ids(selectFitting(mixed, tokenBudget()))).toBe('aLb');
});
it.each([['a graphics card', { gpu: true }], ['another system', { platform: 'darwin' }]])('does not guard %s', (_, change) => {
  Object.assign(at, change, { free: 0 });
  expect(tokenBudget()).toBe(Infinity);
});
it('waits ten minutes at most in one run, also with progress between', async () => {
  vi.useFakeTimers();
  try {
    const wait = new MemoryWait();
    const steps = async (max: number) => { for (let n = 0; n < max; n++) { const step = wait.step(); await vi.advanceTimersByTimeAsync(5000); if (!await step) return n; } return max; };
    expect(await steps(50)).toBe(50);
    expect(await steps(1000)).toBe(70);
    expect(await steps(1000)).toBe(0);
  } finally { vi.useRealTimers(); }
});
