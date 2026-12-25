/**
 * Prefix states — the running sha256 of each mirrored transcript, so that the
 * hub can compare the `prefix` of an append without a read of the whole mirror.
 *
 * It is the same sha256 over the same bytes. A state stands for the file that
 * takes the next bytes (`appendTarget`) and holds only while nobody but the hub
 * changes that file; in doubt the file is read.
 *
 * @module hub/prefix-state
 */

import { createHash, type Hash } from 'node:crypto';
import { FileMemory, fileStamp, MAX_AGE_MS, sameFile, sizeOf } from '../recall/file-memory.js';
import { feedPrefix } from './hash.js';
import { appendTarget } from './mirror.js';

interface PrefixState {
  /** The file as it was read, or as the hub's last append left it. */
  stamp: string;
  /** Over all its bytes. */
  hash: Hash;
  readAt: number;
}

export class PrefixStates {
  private readonly states = new FileMemory<PrefixState>();

  /**
   * sha256 of the first `length` bytes of the file that takes the next bytes of
   * `abs`, or null when they cannot be read. Remembered when that is the whole file.
   */
  digest(abs: string, length: number): string | null {
    const file = appendTarget(abs);
    // From before the read: a change during it makes the state useless.
    const stamp = fileStamp(file);
    let state = this.states.take(abs);
    if (!state || state.stamp !== stamp || sizeOf(stamp) !== length || Date.now() - state.readAt >= MAX_AGE_MS) {
      const hash = createHash('sha256');
      if (!feedPrefix(hash, file, length)) return null;
      if (!stamp || sizeOf(stamp) !== length) return hash.digest('hex');
      state = { stamp, hash, readAt: Date.now() };
    }
    this.states.put(abs, state);
    return state.hash.copy().digest('hex');
  }

  /**
   * Run an append of `body` at `offset` of `abs`, and take the new bytes into its
   * state. The state is gone when the append fails, or when the file before or
   * after it is not the one these bytes make.
   */
  append<T extends { ok: boolean }>(abs: string, offset: number, body: Buffer, write: () => T): T {
    const known = this.states.take(abs);
    const before = fileStamp(appendTarget(abs));
    const result = write();
    // The last bytes of a rewritten transcript move it to the mirror's place.
    const stamp = fileStamp(appendTarget(abs));
    if (!result.ok || !stamp || sizeOf(stamp) !== offset + body.length) return result;
    if (offset === 0) {
      this.states.put(abs, { stamp, hash: createHash('sha256').update(body), readAt: Date.now() });
    } else if (known && known.stamp === before && sameFile(before, stamp)) {
      this.states.put(abs, { ...known, stamp, hash: known.hash.update(body) });
    }
    return result;
  }
}
