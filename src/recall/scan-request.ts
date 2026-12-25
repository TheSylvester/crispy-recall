/**
 * Scan request — a Stop hook that could not ingest its turn asks for a
 * transcript scan at once, instead of when the next one is due.
 *
 * It is a file and not a database row, because such a hook most often failed on
 * a busy database. It is not an argument to the hook's child either: that child
 * leaves when another process holds the embed lock, and the request must not
 * leave with it. The lock holder looks for the file again when it gives the
 * lock back.
 *
 * @module recall/scan-request
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDir } from '../paths.js';

const requestPath = (): string => join(runDir(), 'scan-request');

export function requestScan(): void {
  try {
    mkdirSync(runDir(), { recursive: true });
    writeFileSync(requestPath(), '');
  } catch { /* the periodic scan still comes */ }
}

export function scanRequested(): boolean {
  return existsSync(requestPath());
}

/** Call it BEFORE the scan, so that a request that arrives during it stays. */
export function takeScanRequest(): void {
  try { unlinkSync(requestPath()); } catch { /* none */ }
}
