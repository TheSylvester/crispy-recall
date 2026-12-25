/**
 * Background scan (T2) — an mtimeScan() pass that brings what no Stop hook has
 * brought: the text of turns that still run, and turns whose hook failed.
 *
 * A search on this machine scans by itself (T1); a satellite's query and the
 * vectors depend on this one. A scan reads every changed transcript from its
 * start, which can be hundreds of megabytes while agents work, so it may take a
 * tenth of the time: the pause after a scan is ten times its length. A small
 * index is scanned at every turn, a large one about twice a minute.
 *
 * @module recall/background-scan
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from '../db.js';
import { dbPath, runDir } from '../paths.js';
import { mtimeScan } from './mtime-scan.js';
import { isDue, pauseJob } from './periodic.js';

const JOB = 't2_scan';
const PAUSE_FACTOR = 10;
const MAX_PAUSE_MS = 30_000;

/**
 * A Stop hook that could not ingest its turn asks for a scan at once. The
 * request is a file and not a database row, because such a hook most often
 * failed on a busy database. It is not an argument to the hook's child either:
 * that child leaves when another process holds the embed lock, and the request
 * must not leave with it.
 */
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

export function isScanDue(): boolean {
  return scanRequested() || isDue(getDb(dbPath()), JOB, MAX_PAUSE_MS);
}

/** Returns true when a scan ran. */
export async function scanIfDue(): Promise<boolean> {
  if (!isScanDue()) return false;
  // Before the scan, so that a request that arrives during it stays.
  try { unlinkSync(requestPath()); } catch { /* none */ }
  const start = Date.now();
  try {
    await mtimeScan();
  } finally {
    // One millisecond at least: a pause of zero would let the caller scan again without end.
    const length = Math.max(Date.now() - start, 1);
    pauseJob(getDb(dbPath()), JOB, Math.min(PAUSE_FACTOR * length, MAX_PAUSE_MS));
  }
  return true;
}
