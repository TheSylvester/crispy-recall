/**
 * The end of a log file, without reading all of it: logs grow, and a string
 * cannot hold more than 512 MB.
 *
 * @module read-tail
 */

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export interface Tail {
  /** Whole lines only. */
  text: string;
  /** The file has more than this. */
  truncated: boolean;
}

/** Throws when the file cannot be read. */
export function readTail(path: string, maxBytes: number): Tail {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const want = Math.min(size, maxBytes);
    const start = size - want;
    const buf = Buffer.allocUnsafe(want);
    let read = 0;
    while (read < want) {
      const n = readSync(fd, buf, read, want - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const text = buf.subarray(0, read).toString('utf-8');
    // A positioned read can land inside a line: drop that piece.
    return start > 0 ? { text: text.slice(text.indexOf('\n') + 1 || text.length), truncated: true } : { text, truncated: false };
  } finally {
    closeSync(fd);
  }
}
