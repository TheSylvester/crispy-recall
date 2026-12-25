/**
 * Periodic work — jobs that must run now and then, in whichever process gets
 * there first. Each run is a new short-lived process, so the time of the last
 * one lives in the database (`schema_meta`), not in memory.
 *
 * @module recall/periodic
 */

import type { RecallDb } from '../db.js';

const metaKey = (job: string): string => `last_run:${job}`;

/** Milliseconds until `job` is due again; 0 when it is due, or never ran. */
export function msUntilDue(d: RecallDb, job: string, everyMs: number): number {
  const row = d.get('SELECT value FROM schema_meta WHERE key = ?', [metaKey(job)]) as { value: string } | undefined;
  const age = Date.now() - Number(row?.value ?? NaN);
  // A time in the future (the clock was set back) must not switch the job off.
  return age >= 0 && age < everyMs ? everyMs - age : 0;
}

export function isDue(d: RecallDb, job: string, everyMs: number): boolean {
  return msUntilDue(d, job, everyMs) === 0;
}

/** Record that `job` finished now. */
export function markRun(d: RecallDb, job: string): void {
  d.run('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)', [metaKey(job), String(Date.now())]);
}
