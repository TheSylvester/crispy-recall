import { readGeminiEntries } from '../adapters/gemini/transcript.js';
import { layouts, type TranscriptVendor, type TranscriptEvidence } from './transcript-layout.js';
import { recordEmbedFailure, recordEmbedSuccess, exhaustedEmbedMessageIds } from './embed-failures.js';
/**
 * Message Ingest — Per-session message-level ingestion for the recall pipeline
 *
 * Loads a session through the vendor adapter, strips tool content, and stores
 * one row per user/assistant entry in the messages table. FTS5 indexing
 * happens automatically via triggers on insert.
 *
 * Also handles semantic embedding: after messages are indexed, they can be
 * embedded with Nomic Embed Code and stored as q8 vectors for dual-path search.
 *
 * Preserves message boundaries and uses the entry's uuid as the primary key.
 * Sub-agent progress entries (those with parentToolUseID) are excluded from
 * the parent's rows. NOTE: parent transcripts do NOT retain Task/agent output
 * through this pipeline — stripToolContent removes tool_use/tool_result
 * blocks, so the parent's row is only its own authored narration. That is why
 * subagent LEAF transcripts are ingested too, classified retrieval_class
 * 'agent': durable and explicitly readable, but excluded from default
 * retrieval, vectors, and every embedding selector.
 *
 * Also owns the IngestResult/IngestOptions types used by both this module
 * and the backfill CLI.
 *
 * Designed for both real-time (single session) and batch (backfill) use.
 *
 * Owns: session-level message ingestion + embedding orchestration, ingest types.
 * Does not: discover sessions, manage concurrency, own CLI parsing.
 *
 * @module recall/message-ingest
 */

import { stripToolContent, shouldDropAsMeta } from './transcript-utils.js';
import {
  insertMessages,
  hasSessionMessages,
  insertMessageVectors,
} from './message-store.js';
import { readMirror, readsNewFile } from './mirror-reset.js';
import type {
  MessageRecord, MessageVectorRecord, SessionAliasRecord, SessionProvenanceRecord,
} from './message-store.js';
import {
  ResumeRefused, checkPoint, hasPlainIds, nextPoint, partReaders, rowsOfPoint,
  type ResumePoint, type ResumePoints, type RowPosition, type TranscriptPart,
} from './resume-point.js';
import { classifySession, type HookContext } from './session-classifier.js';
import { DOC_PREFIX, EMBED_VERSION, MAX_EMBED_CHARS } from './embed-config.js';
import { loadEmbedInputs, type UnembeddedMessage } from './embed-queue.js';
import { getDb, openReadonlyDb } from '../db.js';
import { dbPath } from '../paths.js';
import { normalizePath } from '../url-path-resolver.js';
import { deriveProjectKey, upgradeLocalPathKey, wslUncToPosix } from './project-key.js';
import { isUnderRemoteRoot, readMirrorMeta } from './mirror-meta.js';
import { log } from '../log.js';
import { parseJsonlFile } from '../adapters/claude/jsonl-reader.js';
import { adaptClaudeEntries } from '../adapters/claude/claude-entry-adapter.js';
import { parseCodexJsonlFile } from '../adapters/codex/codex-jsonl-reader.js';
import { adaptCodexJsonlRecords } from '../adapters/codex/codex-jsonl-adapter.js';
import type { TranscriptEntry } from '../transcript.js';

// ============================================================================
// Types (originally from ingest.ts, moved here after chunk pipeline removal)
// ============================================================================

export interface IngestResult {
  /** The CANONICAL session id the messages were stored under (may differ from
   *  the requested id — e.g. a Codex child resolved to its rollout UUID). */
  sessionId: string;
  chunksCreated: number;
  /** Indexable records offered; chunksCreated counts newly inserted rows. */
  recordsOffered?: number;
  skipped: boolean;
  error?: string;
  /** How the session was classified ('agent' = cold leaf). Callers use this
   *  to skip embed-pending spawns for subagent-only ingests. */
  retrievalClass?: 'hot' | 'agent';
  /** How the transcript was read, when `resumePoints` were given. */
  read?: { mode: 'tail' | 'full'; bytes: number; reason?: string };
}

export interface IngestOptions {
  /** Scan already read this together with its watermark version. */
  evidence?: TranscriptEvidence;
  projectId?: string;
  /** Pre-derived project key (spec §4.2). The Stop hook derives once from
   *  payload.cwd; the hub push handler passes the satellite's sidecar key.
   *  `null` stores NULL explicitly. */
  projectKey?: string | null;
  force?: boolean;
  /** Full repair: also correct stored messages whose text differs (insertMessages). */
  correct?: boolean;
  verbose?: boolean;
  /** Hook-supplied classification evidence (Stop/SubagentStop payload). */
  hook?: HookContext;
  /** Read a mirror from where the last read ended, and remember where this one
   *  ends (resume-point.ts). Without it the whole file is read. */
  resumePoints?: ResumePoints;
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Extract text content from a single transcript entry.
 *
 * Handles both string and array content formats. For array content, joins
 * only text blocks (filtering out tool_use, tool_result, thinking, etc.).
 * Returns empty string if no text content remains.
 */
export function extractEntryText(entry: TranscriptEntry): string {
  const msg = entry.message;
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.replaceAll('\0', '').trim();
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter(b => b.type === 'text')
      .map(b => (b as { text?: string }).text?.replaceAll('\0', '').trim())
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

/**
 * Load a transcript file into adapted TranscriptEntry[] via the vendor reader.
 *
 * For codex, the CANONICAL session id must be supplied — the adapter
 * synthesizes message_ids from it, and those ids must match the stored rows.
 */
export function loadTranscriptEntries(
  transcriptPath: string,
  vendor: TranscriptVendor,
  canonicalSessionId: string,
): TranscriptEntry[] {
  switch (vendor) {
    case 'claude': {
      const raw = parseJsonlFile(transcriptPath);
      return adaptClaudeEntries(raw as unknown as Record<string, unknown>[]);
    }
    case 'codex': return adaptCodexJsonlRecords(parseCodexJsonlFile(transcriptPath), canonicalSessionId);
    case 'gemini': return readGeminiEntries(transcriptPath, canonicalSessionId);
  }
}

/**
 * How many rows `ingestSessionMessages` WOULD insert for this transcript.
 *
 * Mirrors its steps 2/4/5 exactly (load → stripToolContent → drop sub-agent
 * and meta entries → require a uuid and non-empty text) WITHOUT touching the
 * database. Callers that pass `force: true` use this as a pre-flight: a force
 * ingest that yields zero records DELETES the session's existing rows and
 * vectors (message-store.ts:119-128), so a rotated, unreadable or
 * now-all-boilerplate transcript would silently purge history.
 *
 * Never throws: an unreadable transcript counts as 0, which callers treat as
 * "do not touch this session".
 */
export function countIndexableRecords(
  transcriptPath: string,
  vendor: TranscriptVendor,
  canonicalSessionId: string,
): number {
  let rawEntries: TranscriptEntry[];
  try {
    rawEntries = loadTranscriptEntries(transcriptPath, vendor, canonicalSessionId);
  } catch {
    return 0;
  }
  if (rawEntries.length === 0) return 0;
  const topLevel = stripToolContent(rawEntries)
    .filter((e) => !e.parentToolUseID && !shouldDropAsMeta(e));
  let n = 0;
  for (const entry of topLevel) {
    if (!entry.uuid) continue;
    if (!extractEntryText(entry)) continue;
    n++;
  }
  return n;
}

/**
 * Find the working directory recorded on a session's transcript entries.
 *
 * Claude and Codex both stamp `cwd` on their entries; it's constant for a
 * session. Returns the first non-empty value, or undefined if none carry one
 * (e.g. transcripts of internal/operation entries only).
 */
function entriesCwd(entries: TranscriptEntry[]): string | undefined {
  for (const e of entries) {
    if (e.cwd) return e.cwd;
  }
  return undefined;
}

export function queryLocalEvidence(path: string, sql: string, id: string) {
  const db = openReadonlyDb(path);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    return db.get(sql, [id]);
  } finally { db.close(); }
}

function loadFailure(sessionId: string, err: unknown): IngestResult {
  return { sessionId, chunksCreated: 0, skipped: false, error: `Failed to load session: ${err instanceof Error ? err.message : String(err)}` };
}

/**
 * Ingest a session's messages into the message-level recall index.
 *
 * Flow:
 *   1. Check if already processed (skip unless force)
 *   2. Load entries through the vendor reader on the given transcript path
 *   3. Resolve project_id (caller-provided cwd, else the transcript's own cwd)
 *   4. Strip tool content, filter sub-agent entries
 *   5. Extract text per entry, build MessageRecords
 *   6. Batch insert into SQLite (FTS5 triggers fire automatically)
 *
 * @param sessionId       The session ID to ingest.
 * @param transcriptPath  Absolute path to the vendor JSONL file.
 * @param vendor          Vendor format of the transcript.
 * @param options         Processing options (force, verbose, projectId).
 * @returns               Result with session ID, message count, and skip/error status.
 */
export async function ingestSessionMessages(
  sessionId: string,
  transcriptPath: string,
  vendor: TranscriptVendor,
  options?: IngestOptions,
): Promise<IngestResult> {
  // 0. Classify FIRST — the canonical id must be resolved BEFORE the Codex
  //    adapter synthesizes message_ids from it (message_id is the dedup PK;
  //    ingesting one child under two identities would insert it twice).
  const layout = layouts[vendor];
  const mirrored = isUnderRemoteRoot(transcriptPath);
  // Before the transcript is read: a reset may put another file in its place.
  const mirror = mirrored ? readMirror(getDb(dbPath()), transcriptPath) : undefined;
  const sidecar = mirrored ? readMirrorMeta(transcriptPath) : null;
  const hook = options?.hook ?? sidecar?.hook;
  // Mirrors carry their own evidence. Never consult a hub-local summary.
  const evidence = mirrored ? sidecar : options?.evidence ?? layout.evidence?.read(transcriptPath, sessionId, queryLocalEvidence);
  let classification;
  try {
    classification = classifySession({
      parentEvidence: layout.evidence ? evidence?.parent : undefined,
      sessionId,
      transcriptPath,
      vendor,
      hook,
    });
  } catch (err) {
    return loadFailure(sessionId, err);
  }
  if (classification.unresolvable) {
    return {
      sessionId,
      chunksCreated: 0,
      skipped: true,
      error: 'subagent transcript has no derivable canonical identity — skipped (conservative)',
    };
  }
  const canonicalId = classification.canonicalSessionId;
  const retrievalClass: 'hot' | 'agent' = classification.kind === 'agent' ? 'agent' : 'hot';

  const provenance: SessionProvenanceRecord = {
    sessionId: canonicalId,
    vendor,
    kind: classification.kind,
    parentSessionId: classification.parentSessionId,
    agentDepth: classification.agentDepth,
    agentMeta: classification.agentMeta,
    transcriptPath: transcriptPath.replace(/\\/g, '/'),
  };
  const aliases: SessionAliasRecord[] = classification.aliases.map((aliasId) => ({
    aliasId,
    sessionId: canonicalId,
    source: options?.hook?.agentId === aliasId ? 'hook-agent-id' : 'ingest-request-id',
  }));

  // A transcript without messages still replaces the rows of a session after a
  // force or a reset. Else stale hot rows and vectors would stay.
  const storeNothing = (): IngestResult => {
    const nothing = { sessionId: canonicalId, chunksCreated: 0, retrievalClass };
    if (!options?.force && !(mirror && readsNewFile(mirror))) return { ...nothing, skipped: true };
    try {
      insertMessages([], { ...(options?.force ? { replaceSessionId: canonicalId } : {}), mirror, provenance, aliases });
      return { ...nothing, skipped: true };
    } catch (err) {
      return { ...nothing, skipped: false, error: `DB insert failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  };

  const readPart = partReaders[vendor];
  const points = mirrored && readPart ? options?.resumePoints : undefined;
  let bytes = 0;

  /** Read the transcript, from `point` or from its beginning, and store what it holds. */
  const ingestFrom = (point?: ResumePoint): IngestResult => {
    // 2. Load entries via vendor-dispatched reader on the given transcript path
    let part: TranscriptPart | undefined;
    let rawEntries: TranscriptEntry[];
    try {
      part = points && readPart!(transcriptPath, canonicalId, point);
      rawEntries = part?.entries ?? loadTranscriptEntries(transcriptPath, vendor, canonicalId);
    } catch (err) {
      if (err instanceof ResumeRefused) throw err;
      return { ...loadFailure(canonicalId, err), retrievalClass };
    }
    bytes += part?.bytes ?? 0;

    if (!point && rawEntries.length === 0) {
      return storeNothing();
    }

    // 3. Resolve project_id. The Stop hook passes the session cwd explicitly;
    //    backfill passes nothing, so fall back to the cwd recorded on the
    //    transcript's own entries (both Claude and Codex adapters carry it).
    //    Without this fallback every backfilled session lands with a NULL
    //    project_id and is invisible to project-scoped (default) recall search.
    const rawProjectId = options?.projectId ?? (layout.cwdInTranscript
      ? point?.cwd ?? entriesCwd(rawEntries)
      : evidence?.cwd);
    const projectId = rawProjectId ? normalizePath(rawProjectId) : null;

    //    project_key (spec §4.2): repo identity beside the cwd string. An
    //    explicit key wins (Stop hook, hub push handler) — including an
    //    explicit `null`, which means "the caller derived nothing" and must
    //    NOT fall back to a sidecar read or a derivation. For a MIRRORED
    //    transcript the cwd names a directory that does not exist here, so the
    //    key comes from the satellite's sidecar and deriveProjectKey is NEVER
    //    called. Everything else derives locally through the memoized cache.
    //    A sidecar `path:` key that names a directory THIS machine owns is
    //    upgraded to the repository identity: a Windows satellite working on a
    //    WSL repository saw the hub's filesystem through a mount (U3).
    //    A hub-LOCAL transcript can still carry a `\\wsl$\…` cwd, which derives
    //    through the vanished-directory branch; the hub may own the POSIX
    //    directory it names, so upgrade that key too (U3).
    const localKey = (): string | null => {
      const k = deriveProjectKey(rawProjectId!).key ?? null;
      return k !== null && wslUncToPosix(rawProjectId!) ? upgradeLocalPathKey(k) : k;
    };
    const sidecarKey = (): string | null => {
      const k = sidecar?.key;
      return k === undefined ? null : upgradeLocalPathKey(k);
    };
    const projectKey = rawProjectId
      ? (options?.projectKey !== undefined
          ? options.projectKey
          : (mirrored
              ? sidecarKey()
              : localKey()))
      : null;

    // 4 & 5. One MessageRecord per message
    const identity = { session_id: canonicalId, project_id: projectId, project_key: projectKey, retrieval_class: retrievalClass };
    const start = point?.next ?? { seq: 0 };
    const all = buildRecords(rawEntries, identity, start);
    const { records } = all;

    if (!point && records.length === 0) {
      return storeNothing();
    }
    const plainIds = !points || hasPlainIds(records);
    if (point && !plainIds) throw new ResumeRefused('ids');

    // 6 & 7. Batch insert messages + provenance/aliases in ONE transaction.
    // When force is set, the session's existing rows are cleared inside the
    // SAME transaction as the insert (atomic replace) so a crash can't leave
    // the session transiently empty in the index.
    let inserted = 0;
    const previouslyIndexed = hasSessionMessages(canonicalId);
    try {
      inserted = insertMessages(records, {
        sourceMessageIds: all.sourceIds,
        ...(point ? { after: rowsOfPoint(point) } : {}),
        ...(options?.force ? { replaceSessionId: canonicalId } : {}),
        ...(options?.correct ? { correct: true } : {}),
        mirror,
        provenance,
        aliases,
        // Same identity this chunk's own rows get; back-fills the session's
        // NULL-identity rows atomically with the insert (M2). Runs on every
        // ingest path — push, sweep, backfill — so a sweep of a mirror whose
        // sidecar now carries the key repairs rows without a new push.
        adopt: { sessionId: canonicalId, projectKey, projectId },
      });
    } catch (err) {
      if (err instanceof ResumeRefused) throw err;
      return {
        sessionId: canonicalId,
        chunksCreated: 0,
        skipped: false,
        error: `DB insert failed: ${err instanceof Error ? err.message : String(err)}`,
        retrievalClass,
      };
    }

    if (part && plainIds) {
      const { entries } = part.settled;
      const { records: rows, next } = entries === rawEntries ? all : buildRecords(entries, identity, start);
      const nextOne = nextPoint(point, part, {
        file: mirror?.identity ?? null, sessionId: canonicalId, rows, next, cwd: point?.cwd ?? entriesCwd(entries),
      });
      if (nextOne) points!.put(transcriptPath, nextOne);
    }

    if (!previouslyIndexed && inserted < records.length) {
      log({ source: 'recall:ingest', level: 'warn', summary: `Session ${canonicalId}: ${records.length} records offered, ${inserted} inserted (duplicate message IDs)` });
    }
    return {
      sessionId: canonicalId,
      chunksCreated: inserted,
      recordsOffered: records.length,
      skipped: false,
      retrievalClass,
    };
  };

  if (!points) return ingestFrom();
  const point = points.take(transcriptPath);
  let reason = 'no-point';
  if (point) {
    try {
      if (options?.force || options?.correct) throw new ResumeRefused('repair');
      if (mirror?.reset) throw new ResumeRefused('reset');
      checkPoint(point, transcriptPath, mirror?.identity ?? null, canonicalId);
      return { ...ingestFrom(point), read: { mode: 'tail', bytes } };
    } catch (err) {
      if (!(err instanceof ResumeRefused)) throw err;
      reason = err.reason;
      bytes += err.bytesRead;
    }
  }
  return { ...ingestFrom(), read: { mode: 'full', bytes, reason } };
}

/**
 * One MessageRecord per message of `entries`, which begin at `from`. Tool
 * content, sub-agent entries and meta boilerplate are left out.
 */
function buildRecords(
  entries: TranscriptEntry[],
  identity: Pick<MessageRecord, 'session_id' | 'project_id' | 'project_key' | 'retrieval_class'>,
  from: RowPosition,
): { records: MessageRecord[]; sourceIds: string[]; next: RowPosition } {
  const topLevel = stripToolContent(entries).filter(e => !e.parentToolUseID);
  const records: MessageRecord[] = [];
  let { time } = from;
  let now: number | undefined;

  topLevel.forEach((entry, i) => {
    // Count meta entries in the stable file-order sequence, even when omitted.
    // shouldDropAsMeta whitelists task notifications and cross-session
    // messages — those carry real signal despite the isMeta flag.
    if (shouldDropAsMeta(entry)) return;

    // Skip entries without uuid — can't be the PK
    if (!entry.uuid) return;

    const text = extractEntryText(entry);
    if (!text) return;

    // Conversation time from the entry. Without a readable one, that of the
    // message before it, else now. Never NaN: SQLite stores that as NULL, and
    // INSERT OR IGNORE then drops the message without a word.
    const own = entry.timestamp ? new Date(entry.timestamp).getTime() : NaN;
    if (!Number.isNaN(own)) time = own;

    records.push({
      ...identity,
      message_id: entry.uuid,
      message_seq: from.seq + i,
      message_text: text,
      created_at: time ?? (now ??= Date.now()),
      message_role: entry.message?.role ?? entry.type ?? null,
    });
  });

  return {
    records,
    sourceIds: topLevel.flatMap(e => e.uuid ? [e.uuid] : []),
    next: { seq: from.seq + topLevel.length, time },
  };
}

// ============================================================================
// Semantic Embedding
// ============================================================================

/** Max messages to embed per call. Smaller batches give the parent more
 *  opportunities to check RSS between calls, limiting ONNX memory leak
 *  damage per IPC round-trip (~200ms/msg × 10 = 2s worst case).
 *  Backfill calls embedSessionMessages in a loop, so this doesn't limit
 *  total throughput — just per-call work. */
const MAX_EMBED_BATCH = 10;

/** Hard char cap for the per-item fallback. Each wordpiece token is ≥1 char, so
 *  chars ≤ tokens; 6,000 < the 8,192-token physical batch, so a slice this size
 *  ALWAYS fits and embeds. Used only when a normal MAX_EMBED_CHARS slice still
 *  exceeds the token budget (pathologically dense content — base64/minified
 *  JSON/hex) and 500s, so one poison message can't wedge the whole backfill. */
const SAFE_EMBED_CHARS = 6_000;

/**
 * Embed messages into vector records, resilient to a single oversized
 * message. Fast path embeds the whole batch in one call. If that throws — e.g.
 * one input exceeds the embed server's physical batch and the request 500s,
 * which would otherwise fail (and stall) every message behind it — fall back to
 * embedding each row alone, hard-truncating to SAFE_EMBED_CHARS any row that
 * still fails so it always yields a vector instead of blocking forever. Rows
 * that fail even then (transient: server down) are skipped and retried by the
 * next sweep.
 */
async function embedRowsResilient(messages: UnembeddedMessage[]): Promise<MessageVectorRecord[]> {
  const { embedBatch } = await import('./embedder.js');
  const { quantizeToQ8, computeNorm } = await import('./quantize.js');

  // Prefix every document with DOC_PREFIX (nomic task instruction). Applied once
  // here so it survives both the whole-batch path and the SAFE_EMBED_CHARS
  // fallback slice (which slices from index 0, keeping the prefix at the front).
  // Only the embed *input* is prefixed; the stored message_text is untouched.
  const rows = messages.map((m) => ({
    messageId: m.message_id,
    input: m.embed_text,
    text: DOC_PREFIX + m.embed_text.trim().slice(0, MAX_EMBED_CHARS),
  }));

  const toRecord = ({ messageId, input }: { messageId: string; input: string }, f32: Float32Array): MessageVectorRecord => {
    const { q8, scale } = quantizeToQ8(f32);
    recordEmbedSuccess(messageId);
    return { messageId, input, embeddingQ8: q8, norm: computeNorm(f32), quantScale: scale };
  };

  try {
    const vectors = await embedBatch(rows.map(r => r.text));
    return rows.map((r, j) => toRecord(r, vectors[j]!));
  } catch {
    const records: MessageVectorRecord[] = [];
    for (const r of rows) {
      try {
        const [v] = await embedBatch([r.text]);
        records.push(toRecord(r, v!));
      } catch {
        try {
          const [v] = await embedBatch([r.text.slice(0, SAFE_EMBED_CHARS)]);
          records.push(toRecord(r, v!));
        } catch (err) {
          recordEmbedFailure(r.messageId, String(err));
          log({
            source: 'recall:embed',
            level: 'warn',
            summary: `skipped message ${r.messageId} (embed failed even at ${SAFE_EMBED_CHARS} chars): ${(err as Error).message}`,
          });
        }
      }
    }
    return records;
  }
}

/**
 * Embed a session's indexed messages into q8 vectors for semantic search.
 *
 * Reads messages from the DB (must already be FTS5-indexed), embeds each
 * with Nomic Embed Code, quantizes to q8, and batch-inserts into
 * message_vectors. Only embeds messages that don't have vectors yet
 * (incremental), unless force is set to re-embed everything.
 *
 * The embedding model is lazy-loaded on first call (~2-10s). Subsequent
 * calls reuse the cached model (~200ms/msg on CPU).
 *
 * @param sessionId  The session to embed (must already have messages indexed).
 * @param force      Re-embed even if vectors already exist for this session.
 * @returns          Number of messages embedded, or 0 if skipped/failed.
 */
export async function embedSessionMessages(
  sessionId: string,
  force?: boolean,
): Promise<number> {
  const d = getDb(dbPath());

  // Only fetch messages that don't have vectors yet (unless force).
  // HOT-only (force included): agent leaves are never embedded — a forced
  // re-embed of a leaf session must be a no-op, not a resurrection.
  const rows = d.all(
    `SELECT m.message_id, m.message_text FROM messages m
     WHERE m.session_id = ? AND m.retrieval_class = 'hot'
       ${force ? '' : `AND NOT EXISTS (SELECT 1 FROM message_vectors mv WHERE mv.message_id = m.message_id AND mv.embed_version = ${EMBED_VERSION})`}
     ORDER BY m.message_seq ASC`,
    [sessionId],
  ) as Array<{ message_id: string; message_text: string }>;

  const exhausted = new Set(force ? [] : exhaustedEmbedMessageIds());
  const ids = rows.filter(r => !exhausted.has(r.message_id) && r.message_text.trim()).map(r => r.message_id);
  // Cap batch size to avoid memory spikes (rest catches up on next turn)
  const { selectFitting, tokenBudget } = await import('./embed-memory.js');
  const messages = selectFitting(loadEmbedInputs(ids.slice(0, MAX_EMBED_BATCH)), tokenBudget());
  if (messages.length === 0) return 0;

  // Embed (resilient: one oversized message can't fail the whole batch)
  const records = await embedRowsResilient(messages);

  // Insert
  return insertMessageVectors(records);
}

/**
 * Embed a pre-fetched batch of messages (cross-session).
 *
 * Used by catch-up embedding to process messages from multiple sessions in a
 * single llama-embedding process spawn. Callers are responsible for fetching
 * messages (via getUnembeddedMessages) and managing concurrency.
 *
 * @param messages  What getUnembeddedMessages returned.
 * @returns         Number of messages successfully embedded.
 */
export async function embedMessageBatch(messages: UnembeddedMessage[]): Promise<number> {
  if (messages.length === 0) return 0;

  const embeddable = messages.filter(m => m.embed_text.trim());
  if (embeddable.length === 0) {
    for (const m of messages) recordEmbedFailure(m.message_id, 'No non-whitespace embedding input');
    return 0;
  }

  // Resilient embed: a single message that still exceeds the token budget after
  // truncation no longer 500s the whole batch (and stalls the backfill).
  const records = await embedRowsResilient(embeddable);

  return insertMessageVectors(records);
}
