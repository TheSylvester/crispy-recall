/**
 * Periodic work — jobs that must run now and then, in whichever process gets
 * there first. Each run is a new short-lived process, so the time of the next
 * one lives in the database (`schema_meta`), not in memory.
 *
 * @module recall/periodic
 */

import type { RecallDb } from '../db.js';

const metaKey = (job: string): string => `next_run:${job}`;

/**
 * True unless `job` is paused. `maxPauseMs` is the longest pause its caller ever
 * sets: a longer one means that the clock was set back, and must not switch the
 * job off.
 */
export function isDue(d: RecallDb, job: string, maxPauseMs: number): boolean {
  const row = d.get('SELECT value FROM schema_meta WHERE key = ?', [metaKey(job)]) as { value: string } | undefined;
  const left = Number(row?.value ?? NaN) - Date.now();
  return !(left > 0 && left <= maxPauseMs);
}

/** `job` has just run; the next run is due after `ms`. */
export function pauseJob(d: RecallDb, job: string, ms: number): void {
  d.run('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)', [metaKey(job), String(Math.ceil(Date.now() + ms))]);
}
