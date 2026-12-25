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
/** Codex records whose `result` is a generated image. */
const IMAGE_RESULT_TYPES: ReadonlySet<unknown> = new Set(['Extension', 'image_generation_call', 'image_generation_end']);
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
    // Claude toolUseResult.file.base64.
    case 'base64': return isBase64(value) ? ELIDED_DATA : null;
    case 'result': return IMAGE_RESULT_TYPES.has(parent['type']) && isBase64(value) ? ELIDED_DATA : null;
    default: return null;
  }
}

function isBase64(value: string): boolean {
  return BASE64_HEAD_RE.test(value.slice(0, MIN_ELIDED_CHARS));
}

/**
 * Replace image data anywhere in a freshly parsed record, in place.
 * Iterative: JSON.parse accepts nesting far deeper than the call stack allows.
 */
export function dropImageData(root: unknown): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item !== null && typeof item === 'object') stack.push(item);
      }
      continue;
    }
    const record = node as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      const value = record[key];
      if (typeof value === 'string') {
        const elided = elidedValue(record, key, value);
        if (elided !== null) record[key] = elided;
      } else if (key === 'images' && Array.isArray(value)) {
        // Codex user_message.images: an array of data URIs.
        record[key] = value.map(v => typeof v === 'string' ? elidedValue(record, 'image_url', v) ?? v : v);
      } else if (value !== null && typeof value === 'object') {
        stack.push(value);
      }
    }
  }
}

/** Read exactly `[start, end)`; shorter only if the file was truncated. */
function readRange(fd: number, start: number, end: number): Buffer {
  const out = Buffer.allocUnsafe(end - start);
  let done = 0;
  for (let n; done < out.length && (n = readSync(fd, out, done, out.length - done, start + done)) > 0;) done += n;
  return out.subarray(0, done);
}

interface Line {
  text: string;
  start: number;
  /** The byte after the line and its newline. */
  end: number;
  /** False for a last line without a newline. */
  terminated: boolean;
}

/**
 * Yield each line from byte `offset` on, without its newline. The last line may
 * lack one.
 *
 * A line that crosses a chunk is read again as one exact buffer: collecting
 * and joining its chunks would hold the line twice.
 */
function* readLines(filepath: string, offset: number): Generator<Line> {
  const fd = openSync(filepath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let position = offset;
    let lineStart = offset;
    for (let n; (n = readSync(fd, chunk, 0, chunk.length, position)) > 0; position += n) {
      const bytes = chunk.subarray(0, n);
      for (let from = 0, i; (i = bytes.indexOf(NEWLINE, from)) >= 0; from = i + 1) {
        // Decode whole lines only, so no multi-byte character is ever split.
        const text = lineStart >= position
          ? bytes.toString('utf8', from, i)
          : readRange(fd, lineStart, position + i).toString('utf8');
        const end = position + i + 1;
        yield { text, start: lineStart, end, terminated: true };
        lineStart = end;
      }
    }
    if (lineStart < position) {
      yield { text: readRange(fd, lineStart, position).toString('utf8'), start: lineStart, end: position, terminated: false };
    }
  } finally {
    closeSync(fd);
  }
}

/** What a JSONL file holds from a byte offset to its end. */
export interface JsonlPart<T> {
  records: T[];
  /** Where the line of each record begins. */
  starts: number[];
  /** Records from lines that end with a newline: all, or all but the last. */
  complete: number;
  /** The byte after the last newline. */
  completeEnd: number;
  /** The byte after the last one that was read. */
  end: number;
}

/**
 * Parse the lines of a JSONL file from `offset`, the beginning of a line, with
 * image data dropped.
 *
 * Empty lines are skipped. Malformed JSON goes to `onBadLine` and is skipped.
 * Every other failure THROWS, including a single line too long to decode: a
 * skipped line would look like a clean, shorter transcript, so the watermark
 * would advance and a force ingest would delete the rows already indexed.
 */
export function readJsonlPart<T>(filepath: string, offset: number, onBadLine: (error: Error) => void): JsonlPart<T> {
  const part: JsonlPart<T> = { records: [], starts: [], complete: 0, completeEnd: offset, end: offset };
  for (const { text, start, end, terminated } of readLines(filepath, offset)) {
    part.end = end;
    if (terminated) part.completeEnd = end;
    const trimmed = text.trim();
    if (!trimmed) continue;
    let record: T;
    try {
      record = JSON.parse(trimmed) as T;
    } catch (error) {
      onBadLine(error as Error);
      continue;
    }
    dropImageData(record);
    part.records.push(record);
    part.starts.push(start);
    if (terminated) part.complete++;
  }
  return part;
}

/** Every record of a JSONL file (see `readJsonlPart`). */
export function readJsonlRecords<T>(filepath: string, onBadLine: (error: Error) => void): T[] {
  return readJsonlPart<T>(filepath, 0, onBadLine).records;
}
