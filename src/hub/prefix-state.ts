/**
 * Prefix states — the running sha256 of each mirrored transcript, so that the
 * hub can compare the `prefix` of an append without a read of the whole mirror.
 *
 * It is the same sha256 over the same bytes. A state holds only while nobody
 * but the hub changes the file; in doubt the file is read. The hub itself only
 * appends to a mirror or puts another file in its place. An unfinished rewritten
 * transcript (`.incoming`) has no state, because it can begin again in place.
 *
 * @module hub/prefix-state
 */

import { createHash, type Hash } from 'node:crypto';
import { FileMemory, fileStamp, MAX_AGE_MS, sizeOf, type Written } from '../recall/file-memory.js';
import { feedPrefix } from './hash.js';

interface PrefixState {
  /** The file as it was read, or as the hub's last append left it. */
  stamp: string;
  /** Over all its bytes. */
  hash: Hash;
  readAt: number;
}

/** The states of one daemon. */
export class PrefixStates extends FileMemory<PrefixState> {
  /**
   * sha256 of the first `length` bytes of `file`, or null when they cannot be
   * read. Remembered when that is the whole file.
   */
  digest(file: string, length: number): string | null {
    // From before the read: a change during it makes the state useless.
    const stamp = fileStamp(file);
    let state = this.take(file);
    if (!state || state.stamp !== stamp || sizeOf(stamp) !== length || Date.now() - state.readAt >= MAX_AGE_MS) {
      const hash = createHash('sha256');
      if (!feedPrefix(hash, file, length)) return null;
      if (!stamp || sizeOf(stamp) !== length) return hash.digest('hex');
      state = { stamp, hash, readAt: Date.now() };
    }
    this.put(file, state);
    return state.hash.copy().digest('hex');
  }

  /** The hub's own append of `body` to a file. */
  appended({ file, before, after }: Written, body: Buffer): void {
    let state = this.take(file);
    if (sizeOf(before) === 0) state = { stamp: before, hash: createHash('sha256'), readAt: Date.now() };
    if (state?.stamp === before) this.put(file, { ...state, stamp: after, hash: state.hash.update(body) });
  }
}
