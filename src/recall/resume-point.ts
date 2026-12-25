/**
 * Resume point — how far the hub has read a mirrored transcript, so that the
 * next push needs only the new bytes.
 *
 * A point describes the part of the file before `offset`. It follows from those
 * bytes and the session id alone, never from the database, and it lives in
 * memory only. The hub adds to a mirror or replaces it by another file, so the
 * part stays as it was read. Two more rules make a read from a point store
 * exactly what a read of the whole file stores:
 *
 *   - Nothing in the new bytes changes what the part gave. A Claude entry stands
 *     alone. A Codex tool call takes its output from anywhere in the file, and
 *     the message ids count the entries, so a call id that occurs on both sides
 *     refuses the point.
 *   - The index holds exactly the rows of the part. Another process, a purge or
 *     a second file of the session can change them, so the transaction that
 *     writes compares them (`insertMessages`, option `after`).
 *
 * A refused point costs one read of the whole file, which is always right. So
 * does a point whose last whole read is a day old.
 *
 * @module recall/resume-point
 */

import { createHash, type Hash } from 'node:crypto';
import { statSync } from 'node:fs';
import { adaptClaudeEntries } from '../adapters/claude/claude-entry-adapter.js';
import { parseJsonlPart } from '../adapters/claude/jsonl-reader.js';
import { adaptCodexJsonlRecords } from '../adapters/codex/codex-jsonl-adapter.js';
import { parseCodexJsonlPart, type CodexJsonlEnvelope } from '../adapters/codex/codex-jsonl-reader.js';
import type { JsonlPart } from '../adapters/jsonl-records.js';
import type { TranscriptEntry } from '../transcript.js';
import type { TranscriptVendor } from './transcript-layout.js';

const MAX_POINTS = 2_000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Where the rows of a transcript go on. */
export interface RowPosition {
  /** The next message_seq. */
  seq: number;
  /** Time of the last message that has one. */
  time?: number;
}

export interface ResumePoint {
  /** The file that was read (`fileIdentity`). */
  file: string;
  sessionId: string;
  /** End of the part: the beginning of a line. */
  offset: number;
  /** Adapter entries of the part. The ids of Codex messages count them. */
  entries: number;
  next: RowPosition;
  /** Over id and message_seq of every row of the part. */
  rows: Hash;
  /** The first one in the file, which is the session's. */
  cwd: string;
  /** Codex: every call id in the part. */
  callIds: Set<unknown>;
  fullReadAt: number;
}

/** The point cannot be used. The message is a short reason for the log. */
export class ResumeRefused extends Error {}

/** The points of one daemon, by transcript path. The least recently used go first. */
export class ResumePoints {
  private readonly points = new Map<string, ResumePoint>();

  /** Remove and return: a point is put back only after its rows are stored. */
  take(path: string): ResumePoint | undefined {
    const point = this.points.get(path);
    this.points.delete(path);
    return point;
  }

  put(path: string, point: ResumePoint): void {
    this.points.delete(path);
    this.points.set(path, point);
    if (this.points.size > MAX_POINTS) this.points.delete(this.points.keys().next().value!);
  }

  drop(path: string): void { this.points.delete(path); }
}

/** Throws when the file or the session is no longer the one of the point. */
export function checkPoint(point: ResumePoint, path: string, file: string | null, sessionId: string): void {
  if (point.file !== file) throw new ResumeRefused('other-file');
  if (point.sessionId !== sessionId) throw new ResumeRefused('other-session');
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) < point.offset) throw new ResumeRefused('shorter');
  if (Date.now() - point.fullReadAt >= MAX_AGE_MS) throw new ResumeRefused('old');
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** What a transcript holds from a point, or from its beginning, to its end. */
export interface TranscriptPart {
  entries: TranscriptEntry[];
  /** So many of the entries belong to the part that the next point covers. */
  settled: number;
  /** End of that part. */
  offset: number;
  /** Codex: the call ids in it. */
  callIds: Set<unknown>;
  bytes: number;
}

interface Format<T> {
  parse(path: string, offset: number): JsonlPart<T>;
  adapt(records: T[], sessionId: string, firstEntry: number): TranscriptEntry[];
  /** How many of the first `complete` records the next point can cover. */
  settle(records: T[], complete: number): number;
  callId(record: T): unknown;
}

const claude: Format<Record<string, unknown>> = {
  parse: (path, offset) => parseJsonlPart(path, offset) as unknown as JsonlPart<Record<string, unknown>>,
  adapt: adaptClaudeEntries,
  settle: (_records, complete) => complete,
  callId: () => undefined,
};

const codex: Format<CodexJsonlEnvelope> = {
  parse: parseCodexJsonlPart,
  adapt: adaptCodexJsonlRecords,
  settle: beforeOpenCall,
  callId: record => (toolCall(record) ?? toolOutput(record)) || undefined,
};

const callIdOf = (record: CodexJsonlEnvelope, ...types: string[]): unknown =>
  record.type === 'response_item' && types.includes(record.payload['type'] as string) ? record.payload['call_id'] : undefined;
const toolCall = (r: CodexJsonlEnvelope): unknown => callIdOf(r, 'function_call', 'custom_tool_call');
const toolOutput = (r: CodexJsonlEnvelope): unknown => callIdOf(r, 'function_call_output', 'custom_tool_call_output');

/**
 * Records up to the last place where no tool call waits for its output. This
 * only avoids refusals: a wrong place costs a whole read. So a call that still
 * waits when the next turn begins is given up.
 */
function beforeOpenCall(records: CodexJsonlEnvelope[], complete: number): number {
  const open = new Set<unknown>();
  let settled = 0;
  for (let i = 0; i < complete; i++) {
    const record = records[i]!;
    if (record.type === 'turn_context') open.clear();
    const call = toolCall(record);
    if (call) open.add(call);
    open.delete(toolOutput(record));
    if (open.size === 0) settled = i + 1;
  }
  return settled;
}

function readPart<T>(format: Format<T>, path: string, sessionId: string, from: ResumePoint | undefined): TranscriptPart {
  const offset = from?.offset ?? 0;
  const firstEntry = from?.entries ?? 0;
  const { records, starts, complete, completeEnd, end } = format.parse(path, offset);
  if (from && records.some(r => from.callIds.has(format.callId(r)))) throw new ResumeRefused('call-id');

  const entries = format.adapt(records, sessionId, firstEntry);
  const settled = format.settle(records, complete);
  const settledRecords = records.slice(0, settled);
  return {
    entries,
    settled: settled === records.length ? entries.length : format.adapt(settledRecords, sessionId, firstEntry).length,
    offset: starts[settled] ?? completeEnd,
    callIds: new Set(settledRecords.map(format.callId).filter(id => id !== undefined)),
    bytes: end - offset,
  };
}

type PartReader = (path: string, sessionId: string, from: ResumePoint | undefined) => TranscriptPart;

/** Gemini has none: its entries are sorted, so a new line can come before old ones. */
export const partReaders: Partial<Record<TranscriptVendor, PartReader>> = {
  claude: (...args) => readPart(claude, ...args),
  codex: (...args) => readPart(codex, ...args),
};

// ---------------------------------------------------------------------------
// The next point
// ---------------------------------------------------------------------------

type Row = { message_id: string; message_seq: number };

const addRow = (hash: Hash, id: string, seq: number): void => { hash.update(`${id}\0${seq}\n`); };

/** Digest of the rows that the index must hold before the new messages. */
export const rowsOfPoint = (point: ResumePoint): string => point.rows.copy().digest('hex');

/** The same over rows of `sessionId` from the index, where an id can have the session as its prefix. */
export function digestStoredRows(sessionId: string, rows: Row[]): string {
  const prefix = `session:${sessionId}:`;
  const hash = createHash('sha256');
  for (const { message_id: id, message_seq: seq } of rows.sort((a, b) => a.message_seq - b.message_seq)) {
    addRow(hash, id.startsWith(prefix) ? id.slice(prefix.length) : id, seq);
  }
  return hash.digest('hex');
}

/**
 * The point after `part`, from the point the part began at. None while the
 * transcript has no message or no cwd yet: a later line can still give the
 * session its identity.
 */
export function nextPoint(
  from: ResumePoint | undefined,
  part: TranscriptPart,
  read: { file: string | null; sessionId: string; cwd: string | undefined; rows: Row[]; next: RowPosition },
): ResumePoint | undefined {
  if (!read.file || !read.cwd || (!from && read.rows.length === 0)) return undefined;
  const rows = from?.rows ?? createHash('sha256');
  for (const row of read.rows) addRow(rows, row.message_id, row.message_seq);
  const callIds = from?.callIds ?? new Set();
  for (const id of part.callIds) callIds.add(id);
  return {
    file: read.file, sessionId: read.sessionId, offset: part.offset,
    entries: (from?.entries ?? 0) + part.settled, next: read.next, rows, cwd: read.cwd, callIds,
    fullReadAt: from?.fullReadAt ?? Date.now(),
  };
}
