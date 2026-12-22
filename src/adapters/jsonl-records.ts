/**
 * Streaming JSONL record reader shared by the Claude and Codex adapters.
 *
 * A transcript can exceed V8's maximum string length (~512 MB), nearly all of
 * it base64 images. So the file is never held as one string, and image data is
 * dropped from each record before the next line is read. Recall indexes text
 * only; the transcript on disk is never changed.
 *
 * @module adapters/jsonl-records
 */

import { closeSync, openSync, readSync } from 'node:fs';

const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 0x0a;

/** Shorter values are kept: dropping them saves nothing. */
const MIN_ELIDED_CHARS = 1024;
const BASE64_HEAD_RE = /^[A-Za-z0-9+/=\r\n]+$/;

// Constants, never a slice of the original value: a V8 sliced string keeps its
// whole parent alive. Both stay truthy and keep the shape the adapters test.
export const ELIDED_DATA = 'elided';
export const ELIDED_DATA_URI = 'data:image/elided;base64,elided';

/**
 * The replacement for an image-data field, or null to keep the value.
 * Fields are named exactly, so text that only LOOKS like base64 is untouched.
 */
function elidedValue(parent: Record<string, unknown>, key: string, value: string): string | null {
  if (value.length < MIN_ELIDED_CHARS) return null;
  switch (key) {
    // Codex input_image / image items.
    case 'image_url': return value.startsWith('data:') ? ELIDED_DATA_URI : null;
    // Claude content blocks: { type: 'base64', media_type, data }.
    case 'data': return parent['type'] === 'base64' ? ELIDED_DATA : null;
    // Claude toolUseResult.file.base64, and Codex Extension items (image tools).
    case 'base64': return isBase64(value) ? ELIDED_DATA : null;
    case 'result': return parent['type'] === 'Extension' && isBase64(value) ? ELIDED_DATA : null;
    default: return null;
  }
}

function isBase64(value: string): boolean {
  return BASE64_HEAD_RE.test(value.slice(0, MIN_ELIDED_CHARS));
}

/** Replace image data anywhere in a freshly parsed record, in place. */
export function dropImageData(node: unknown): void {
  if (node === null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) dropImageData(item);
    return;
  }
  const record = node as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (typeof value === 'string') {
      const elided = elidedValue(record, key, value);
      if (elided !== null) record[key] = elided;
    } else {
      dropImageData(value);
    }
  }
}

/** Yield each line's bytes, without its newline. The last line may lack one. */
function* readLines(filepath: string): Generator<Buffer> {
  const fd = openSync(filepath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let pending: Buffer[] = [];
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      const bytes = chunk.subarray(0, n);
      let start = 0;
      for (let end; (end = bytes.indexOf(NEWLINE, start)) >= 0; start = end + 1) {
        const tail = bytes.subarray(start, end);
        yield pending.length === 0 ? tail : Buffer.concat([...pending, tail]);
        pending = [];
      }
      // Copy: the next read overwrites `chunk`.
      if (start < n) pending.push(Buffer.from(bytes.subarray(start)));
    }
    if (pending.length > 0) yield Buffer.concat(pending);
  } finally {
    closeSync(fd);
  }
}

/**
 * Parse every line of a JSONL file, with image data dropped.
 *
 * Empty lines are skipped. A line that cannot be decoded or parsed goes to
 * `onBadLine` and is skipped. Throws when the file cannot be read.
 */
export function readJsonlRecords<T>(filepath: string, onBadLine: (error: Error) => void): T[] {
  const records: T[] = [];
  for (const bytes of readLines(filepath)) {
    try {
      // Decode whole lines only, so no multi-byte character is ever split.
      const line = bytes.toString('utf8').trim();
      if (!line) continue;
      const record = JSON.parse(line) as T;
      dropImageData(record);
      records.push(record);
    } catch (error) {
      onBadLine(error as Error);
    }
  }
  return records;
}
