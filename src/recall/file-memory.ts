/**
 * File memory — what the hub's daemon remembers of the transcripts it mirrors,
 * and how it sees that a file is no longer the one it remembers.
 *
 * In memory only. Who forgets or doubts something reads the whole file, which
 * is always right.
 *
 * @module recall/file-memory
 */

import { fstatSync, statSync, type BigIntStats } from 'node:fs';

/** Four months of pushes from four satellites needed 500 to read almost nothing twice. */
const MAX_FILES = 500;
/** What is remembered of a file is taken from the whole file again after a day. */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** One thing to remember of each file, by transcript path. The least recently used go first. */
export class FileMemory<T> {
  private readonly files = new Map<string, T>();

  /** Remove and return. The caller puts it back when it still holds. */
  take(path: string): T | undefined {
    const value = this.files.get(path);
    this.files.delete(path);
    return value;
  }

  put(path: string, value: T): void {
    this.files.set(path, value);
    if (this.files.size > MAX_FILES) this.files.delete(this.files.keys().next().value!);
  }
}

/** An append of the hub to a mirror, as the file itself shows it. */
export interface Written {
  file: string;
  /** Stamps of the file, before and after the bytes. */
  before: string;
  after: string;
}

/**
 * Another one after every write, cut or replacement of the file, but for a
 * change of equal size a few milliseconds after the one before: the clock of the
 * file system is that coarse. The daily whole read is there for such a case.
 */
export const stampOf = (st: BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}`;
export const sizeOf = (stamp: string): number => Number(stamp.split(':')[2]);

/** Never throws: an append or a read that succeeded must not fail for its stamp. */
export function fileStamp(file: string | number): string | null {
  try {
    return stampOf(typeof file === 'number' ? fstatSync(file, { bigint: true }) : statSync(file, { bigint: true }));
  } catch { return null; }
}
