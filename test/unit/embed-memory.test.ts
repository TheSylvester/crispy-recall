/** On the processor alone, a text waits until the free memory holds it. */
import { beforeEach, expect, it, vi } from 'vitest';

const GB = 1024 ** 3;
const at = vi.hoisted(() => ({ platform: 'linux', total: 16 * 1024 ** 3, free: 0, gpu: false, disposed: 0, afterDispose: 0 }));
vi.mock('node:os', async (importOriginal) => ({ ...await importOriginal<typeof import('node:os')>(), platform: () => at.platform, totalmem: () => at.total }));
vi.mock('../../src/recall/available-memory.js', () => ({ availableMemory: () => at.free }));
vi.mock('../../src/recall/embedder.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/recall/embedder.js')>(),
  usesGpu: () => at.gpu,
  disposeEmbedder: async () => { at.disposed++; at.free += at.afterDispose; },
}));

import { MemoryWait, fittingNow, memoryFor, selectFitting } from '../../src/recall/embed-memory.js';

const message = (id: string, chars: number) => ({ message_id: id, session_id: 's', message_text: '', embed_text: 'x'.repeat(chars) });
const ids = (ms: Array<{ message_id: string }>) => ms.map(m => m.message_id).join('');
const mixed = [message('a', 300), message('L', 14_000), message('b', 300)];
beforeEach(() => Object.assign(at, { platform: 'linux', total: 16 * GB, free: 2.2 * GB, gpu: false, disposed: 0, afterDispose: 0 }));

it('covers the measured peak of the model at each size, with the reserve on top', () => {
  for (const [tokens, peakKb] of [[480, 395_448], [990, 467_000], [2000, 693_756], [4000, 1_472_520], [8000, 4_469_256]] as const) {
    const need = memoryFor(tokens) - 1.5 * GB;
    expect(need).toBeGreaterThan(peakKb * 1024);
    expect(need).toBeLessThan(peakKb * 1024 * 1.35);
  }
  expect(memoryFor(100_000)).toBe(memoryFor(8192));
});
it('takes the short messages and leaves the long one', async () => {
  expect(ids(await fittingNow(mixed))).toBe('ab');
});
it('takes everything when the memory is there', async () => {
  at.free = 6.3 * GB;
  expect(ids(await fittingNow(mixed))).toBe('aLb');
  expect(at.disposed).toBe(0);
});
it('counts the messages of one batch together', () => {
  const many = Array.from({ length: 80 }, (_, i) => message(String(i), 1000));
  const taken = selectFitting(many, memoryFor(4096)).length;
  expect(taken).toBe(4);
  expect(selectFitting(many, memoryFor(8192))).toHaveLength(80);
});
it('ends an idle server before it says that the memory is missing', async () => {
  at.afterDispose = 4.2 * GB;
  expect(ids(await fittingNow(mixed))).toBe('aLb');
  expect(at.disposed).toBe(1);
});
it.each([['a graphics card', { gpu: true }], ['another system', { platform: 'darwin' }], ['a machine too small for the reserve', { total: 8 * GB }]])('does not guard %s', async (_, change) => {
  Object.assign(at, change, { free: 0 });
  expect(ids(await fittingNow(mixed))).toBe('aLb');
});
it('waits ten minutes at most, counted from the last progress', async () => {
  vi.useFakeTimers();
  try {
    const wait = new MemoryWait();
    const steps = async () => { let n = 0; for (;;) { const step = wait.step(); await vi.advanceTimersByTimeAsync(5000); if (!await step) return n; n++; } };
    expect(await steps()).toBe(120);
    wait.reset();
    expect(await steps()).toBe(120);
  } finally { vi.useRealTimers(); }
});
