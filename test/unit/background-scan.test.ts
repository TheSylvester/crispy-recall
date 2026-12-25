/** How long the background scan pauses: ten times its length, 30 s at most. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const scan = vi.hoisted(() => ({ run: async (): Promise<void> => {}, count: 0 }));
vi.mock('../../src/recall/mtime-scan.js', () => ({ mtimeScan: () => { scan.count++; return scan.run(); } }));

import { _setTestRoot } from '../../src/paths.js';
import { _resetDb } from '../../src/db.js';
import { isScanDue, requestScan, scanIfDue } from '../../src/recall/background-scan.js';

let home: string, restore: () => void;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'recall-background-scan-'));
  restore = _setTestRoot(home);
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
  scan.count = 0;
});
afterEach(() => { vi.useRealTimers(); _resetDb(); restore(); rmSync(home, { recursive: true, force: true }); });

const takes = (ms: number) => async () => { vi.setSystemTime(Date.now() + ms); };
/** Milliseconds from the end of a scan to the next one that is due. */
function pause(): number {
  const start = Date.now();
  let ms = 0;
  while (!isScanDue()) vi.setSystemTime(start + ++ms);
  return ms;
}

describe('scanIfDue', () => {
  it.each([[0, 10], [40, 400], [2_999, 29_990], [3_000, 30_000], [60_000, 30_000]])('a scan of %i ms pauses %i ms', async (length, expected) => {
    scan.run = takes(length);
    expect(await scanIfDue()).toBe(true);
    expect(await scanIfDue()).toBe(false);
    expect(pause()).toBe(expected);
    expect(scan.count).toBe(1);
  });

  it('pauses after a scan that failed too', async () => {
    scan.run = async () => { vi.setSystemTime(Date.now() + 100); throw new Error('no'); };
    await expect(scanIfDue()).rejects.toThrow('no');
    expect(pause()).toBe(1_000);
  });

  it('keeps a request that arrives during a scan', async () => {
    scan.run = async () => { vi.setSystemTime(Date.now() + 5_000); requestScan(); };
    await scanIfDue();
    expect(isScanDue()).toBe(true);
  });
});
