/**
 * Resume point — how far the hub has read a mirrored transcript, so that the
 * next push needs only the new bytes.
 *
 * A point describes the part of the file before `offset`. It follows from those
 * bytes and the session id alone, never from later bytes or the database, and it
 * lives in memory only. Three rules make a read from a point store exactly what
 * a read of the whole file stores:
 *
 *   - The part is still what was read: only the hub's own appends have changed
 *     the file since (`ResumePoints.append`).
 *   - Nothing in the new bytes changes what the part gives. A Claude entry
 *     stands alone. A Codex tool call takes its output from anywhere in the
 *     file, and the message ids count the entries, so a call id that occurs on
 *     both sides refuses the point.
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
import { fileIdentity } from './mirror-reset.js';
import type { TranscriptVendor } from './transcript-layout.js';

/** Ten days of pushes from four satellites needed 500 to read almost nothing twice. */
const MAX_POINTS = 500;
/** Ten times as many as the longest known transcript has. */
const MAX_CALL_IDS = 10_000;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Where the rows of a transcript go on. */
export interface RowPosition {
  /** The next message_seq. */
  seq: number;
  /** Time of the last message that has one. */
  time?: number;
}

export interface ResumePoint {
  /** The file as it was read, or as the hub's last append left it. */
  stamp: string;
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

/** The point cannot be used, for a short `reason` that goes to the log. */
export class ResumeRefused extends Error {
  constructor(readonly reason: string, readonly bytesRead = 0) { super(`resume point refused: ${reason}`); }
}

/**
 * Another one after every write, cut or replacement of the file, but for a
 * change of equal size a few milliseconds after the one before: the clock of the
 * file system is that coarse. The daily whole read is there for such a case.
 * Never throws: an append or a read that succeeded must not fail for its point.
 */
function fileStamp(path: string): string | null {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.dev}:${st.ino}:${st.size}:${st.ctimeNs}`;
  } catch { return null; }
}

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

  /**
   * Run an append of the hub to the file at `path`. Its point stays valid when
   * nobody else has changed the file since, and the append does not fail or put
   * another file in its place.
   */
  append<T>(path: string, write: () => T): T {
    const point = this.take(path);
    const file = fileIdentity(path);
    const known = point?.stamp === fileStamp(path);
    const result = write();
    const stamp = fileStamp(path);
    if (point && known && stamp && fileIdentity(path) === file) this.put(path, { ...point, stamp });
    return result;
  }
}

/** Throws when the file or the session is no longer the one of the point. */
export function checkPoint(point: ResumePoint, path: string, sessionId: string): void {
  if (point.stamp !== fileStamp(path)) throw new ResumeRefused('changed');
  if (point.sessionId !== sessionId) throw new ResumeRefused('other-session');
  if (Date.now() - point.fullReadAt >= MAX_AGE_MS) throw new ResumeRefused('old');
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** What a transcript holds from a point, or from its beginning, to its end. */
export interface TranscriptPart {
  entries: TranscriptEntry[];
  bytes: number;
  /** The file before it was read. */
  stamp: string | null;
  /** The beginning of it, up to where the next point can be. */
  settled: {
    /** What these lines give alone. With an open call or a last line that can
     *  still change, that is not always the beginning of `entries`. */
    entries: TranscriptEntry[];
    end: number;
    callIds: unknown[];
  };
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
  const stamp = fileStamp(path);
  const { records, starts, complete, completeEnd, end } = format.parse(path, offset);
  const bytes = end - offset;
  if (from && records.some(r => from.callIds.has(format.callId(r)))) throw new ResumeRefused('call-id', bytes);

  const entries = format.adapt(records, sessionId, firstEntry);
  const settled = records.slice(0, format.settle(records, complete));
  return {
    entries, bytes, stamp,
    settled: {
      entries: settled.length === records.length ? entries : format.adapt(settled, sessionId, firstEntry),
      end: starts[settled.length] ?? completeEnd,
      callIds: settled.map(format.callId).filter(id => id !== undefined),
    },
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

/** As JSON: no id can look like two rows, or like the text that SQLite makes of a broken one. */
const addRow = (hash: Hash, id: string, seq: number): void => { hash.update(`${JSON.stringify([id, seq])}\n`); };

/** Digest of the rows that the index must hold before the new messages. */
export const rowsOfPoint = (point: ResumePoint): string => point.rows.copy().digest('hex');

/**
 * True when the session `sessionId` holds exactly the rows of `digest`, apart
 * from those with the ids of the new messages. A row can stand under the
 * scoped form of its id. When one id stands there in both forms, the new messages
 * and the old ones can mean the same row, and only a whole read decides that.
 */
export function holdsRows(digest: string, sessionId: string, stored: Row[], newIds: Set<string>): boolean {
  const scope = `session:${sessionId}:`;
  const all = new Set(stored.map(r => r.message_id));
  if (stored.some(r => all.has(scope + r.message_id))) return false;
  const hash = createHash('sha256');
  for (const { message_id: id, message_seq: seq } of stored.filter(r => !newIds.has(r.message_id)).sort((a, b) => a.message_seq - b.message_seq)) {
    addRow(hash, id.startsWith(scope) ? id.slice(scope.length) : id, seq);
  }
  return hash.digest('hex') === digest;
}

/**
 * The point after `part`, from the point the part began at. None while the
 * transcript has no message or no cwd yet: a later line can still give the
 * session its identity.
 */
export function nextPoint(
  from: ResumePoint | undefined,
  { settled, stamp }: TranscriptPart,
  read: { sessionId: string; cwd: string | undefined; rows: Row[]; next: RowPosition },
): ResumePoint | undefined {
  if (!stamp || !read.cwd || (!from && read.rows.length === 0)) return undefined;
  const rows = from?.rows ?? createHash('sha256');
  for (const row of read.rows) addRow(rows, row.message_id, row.message_seq);
  const callIds = from?.callIds ?? new Set();
  for (const id of settled.callIds) callIds.add(id);
  if (callIds.size > MAX_CALL_IDS) return undefined;
  return {
    stamp, sessionId: read.sessionId, offset: settled.end,
    entries: (from?.entries ?? 0) + settled.entries.length, next: read.next, rows, cwd: read.cwd, callIds,
    fullReadAt: from?.fullReadAt ?? Date.now(),
  };
}
