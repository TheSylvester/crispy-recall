import { layouts, type TranscriptVendor } from './transcript-layout.js';
/**
 * Message Store — Message-level persistence for the recall pipeline
 *
 * SQLite storage for transcript messages (FTS5-indexed) and their embedding
 * vectors (q8-quantized Nomic Embed Code). One row per user/assistant entry.
 * Sole persistence layer for the recall pipeline — the old chunk-based
 * pipeline has been removed.
 *
 * FTS5 search provides keyword matching; the message_vectors table stores
 * q8 embeddings for semantic similarity search. Both paths are orchestrated
 * by vector-search.ts.
 *
 * DB access goes through db.ts; path comes from paths.ts.
 * Write functions ensure ~/.recall/ exists (once); read functions assume
 * the DB is already initialized.
 *
 * @module recall/message-store
 */

import { getDb, type RecallDb } from '../db.js';
import { dbPath, ensureDir as ensureRecallDir } from '../paths.js';
import { sanitizeFts5Query } from './query-sanitizer.js';
import { dotProductQ8 } from './quantize.js';
import { TopN } from './top-n.js';
import { EMBED_VERSION } from './embed-config.js';
import { mirrorHostRoot } from './mirror-meta.js';
import { takeReset, type MirrorRead } from './mirror-reset.js';
import { ResumeRefused, digestStoredRows } from './resume-point.js';
import { NEEDS_VECTOR_SQL, dequeueEmbedded, loadEmbedInputs, requeueSession } from './embed-queue.js';

// ============================================================================
// Types
// ============================================================================

/** A single message entry from a transcript, stored for FTS5 search. */
export interface MessageRecord {
  message_id: string;
  session_id: string;
  message_seq: number;
  message_text: string;
  project_id: string | null;
  created_at: number;         // unix timestamp ms
  message_role: string | null;
  /** 'hot' (canonical root; default) or 'agent' (durable leaf provenance —
   *  explicitly readable, excluded from default retrieval and vectors). */
  retrieval_class?: 'hot' | 'agent';
  /** Repo-derived project identity (spec §4): `git:`/`origin:`/`path:` prefixed,
   *  NULL when the transcript carries no cwd or a derivation was transient. */
  project_key?: string | null;
}

/** Durable per-session provenance persisted alongside an ingest. */
export interface SessionProvenanceRecord {
  sessionId: string;
  vendor: TranscriptVendor;
  kind: 'root' | 'agent';
  parentSessionId: string | null;
  agentDepth: number | null;
  /** JSON-able metadata bag (agent path/type, hook agent_id, …). */
  agentMeta: Record<string, unknown> | null;
  transcriptPath: string | null;
}

/** Alias identifier → canonical session mapping (e.g. hook agent_id). */
export interface SessionAliasRecord {
  aliasId: string;
  sessionId: string;
  source: string;
}

// ============================================================================
// DB Access
// ============================================================================

let dirEnsured = false;

function db() {
  return getDb(dbPath());
}

/** Ensure ~/.recall/ exists before writes (cached after first call). */
function ensureDir() {
  if (!dirEnsured) {
    ensureRecallDir();
    dirEnsured = true;
  }
}

// ============================================================================
// Write Functions
// ============================================================================

/**
 * Batch-insert messages into the messages table.
 * Uses a transaction for atomicity. FTS5 sync triggers fire automatically
 * (four-state: only 'hot' rows enter/leave the filtered index).
 *
 * When `opts.replaceSessionId` is set, the existing rows for that session are
 * deleted inside the SAME transaction as the insert, so a force re-ingest can
 * never leave the session transiently empty in the index on a crash/rollback.
 *
 * After a mirror reset the rows are replaced the same way.
 *
 * `opts.provenance` / `opts.aliases` persist the session's classification in
 * the SAME transaction. When provenance reclassifies an already-ingested
 * session to 'agent' (e.g. a SubagentStop arriving after a T1 scan indexed a
 * Codex child as hot), existing rows are flipped cold and their vectors
 * deleted here — INSERT OR IGNORE alone would leave stale hot rows behind.
 */
export function insertMessages(
  messages: MessageRecord[],
  opts?: {
    replaceSessionId?: string;
    /** The stored text of a message is corrected when the source has another.
     *  Not where an id is only a position: a transcript that lost its beginning
     *  would put its texts under the ids of other messages. */
    correct?: boolean;
    /** The mirror that was read, for a pending reset (mirror-reset.ts). */
    mirror?: MirrorRead;
    provenance?: SessionProvenanceRecord;
    aliases?: SessionAliasRecord[];
    /**
     * Identity a later chunk taught us, applied to this session's rows that
     * were stored blind (NULL project_key / empty project_id) INSIDE this
     * transaction. Rows go in with INSERT OR IGNORE, so without this a row
     * written while the satellite had no cwd/key keeps NULL forever and the
     * session is reachable only through `--all`. Strictly NULL-only: a row
     * that already carries an identity was keyed by something that knew more.
     * Being in the transaction makes adoption part of ingest success: if it
     * fails, the chunk's rows roll back too, the caller reports an error, no
     * watermark advances, and the next sweep/retry re-ingests and adopts.
     */
    adopt?: { sessionId: string; projectKey: string | null; projectId: string | null };
    /** Includes omitted meta UUIDs, so old meta rows do not mimic truncation. */
    sourceMessageIds?: string[];
    /**
     * The messages are the new end of a transcript, and this is the digest of
     * the rows before them (resume-point.ts). Throws ResumeRefused and writes
     * nothing when the session holds other rows. Needs `provenance`.
     */
    after?: string;
  },
): number {
  if (messages.length === 0 && !opts?.replaceSessionId && !opts?.provenance) return 0;

  ensureDir();
  const d = db();

  // BEGIN IMMEDIATE (not deferred): take the write lock up front so a
  // contended writer WAITS on busy_timeout and serializes. A deferred BEGIN
  // opens a read snapshot first, and the later read→write upgrade throws
  // SQLITE_BUSY_SNAPSHOT the busy handler can't wait on — the exact "database
  // is locked" the WAL migration must eliminate for concurrent Stop hooks.
  d.exec('BEGIN IMMEDIATE');
  let inserted = 0;
  try {
    const mirror = opts?.mirror;
    const sessionId = opts?.provenance?.sessionId;
    if (mirror && sessionId) assertSameMachine(d, sessionId, mirror.path);
    const reset = mirror && sessionId ? takeReset(d, mirror) : false;
    const replaced = opts?.replaceSessionId ?? (reset ? sessionId : undefined);
    if (replaced) {
      // Delete vectors explicitly (belt-and-suspenders with the CASCADE), then
      // messages — the messages_fts delete trigger fires automatically.
      d.run('DELETE FROM message_vectors WHERE message_id IN (SELECT message_id FROM messages WHERE session_id = ?)', [replaced]);
      d.run('DELETE FROM messages WHERE session_id = ?', [replaced]);
    }
    if (reset) {
      // Some of these rows may have come from another file of the session: read it again.
      d.run(`DELETE FROM ingest_watermark WHERE transcript_path LIKE '%' || ? || '.jsonl' AND transcript_path != ?`, [sessionId, mirror!.path]);
    }
    const correct = opts?.correct && !(opts.provenance && layouts[opts.provenance.vendor].positionalIds);
    const seen = new Set<string>();
    const stmt = d.prepare(
      `INSERT OR IGNORE INTO messages
       (message_id, session_id, message_seq, message_text, project_id, created_at, message_role, retrieval_class, project_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const invalidatedSessions = new Set<string>();
    const sourceIds = new Map<string, Set<string>>();
    if (opts?.after !== undefined && sessionId) sourceIds.set(sessionId, new Set());
    for (const m of messages) {
      const ids = sourceIds.get(m.session_id) ?? new Set<string>();
      ids.add(m.message_id); ids.add(`session:${m.session_id}:${m.message_id}`);
      sourceIds.set(m.session_id, ids);
    }
    if (opts?.provenance && opts.sourceMessageIds) {
      const sid = opts.provenance.sessionId;
      const ids = sourceIds.get(sid);
      for (const id of opts.sourceMessageIds) { ids?.add(id); ids?.add(`session:${sid}:${id}`); }
    }
    const partialSessions = new Map<string, number>();
    // Highest message_seq this session already holds, tracked in memory and
    // bumped as we insert. `messages` has no (session_id, message_seq) index,
    // so the per-row `WHERE message_seq >= ?` probe this replaces made a
    // first-time or forced ingest of an N-row session O(N^2).
    const maxStoredSeq = new Map<string, number>();
    // The rows that each session holds, id → message_seq. Kept equal to the
    // table below, so that a row that is there already needs no statement.
    const storedRows = new Map<string, Map<string, number>>();
    for (const [sid, ids] of sourceIds) {
      const stored = d.all('SELECT message_id, message_seq FROM messages WHERE session_id = ?', [sid]) as Array<{ message_id: string; message_seq: number }>;
      const max = stored.reduce((acc, r) => Math.max(acc, r.message_seq), -1);
      maxStoredSeq.set(sid, max);
      storedRows.set(sid, new Map(stored.map(r => [r.message_id, r.message_seq])));
      // A rotated/truncated source cannot establish a replacement global order.
      // Keep the indexed prefix and append new rows rather than colliding with it.
      const others = stored.filter(r => !ids.has(r.message_id));
      if (opts?.after !== undefined) {
        if (digestStoredRows(sid, others) !== opts.after) throw new ResumeRefused('rows');
      } else if (others.length > 0) {
        partialSessions.set(sid, max);
      }
    }
    const inAnySession = d.prepare('SELECT 1 FROM messages WHERE message_id = ?');
    for (const m of messages) {
      // Preserve legacy UUID anchors for the owning session. Forked transcripts
      // can repeat those UUIDs, so use a session-scoped fallback on collision.
      const scopedId = `session:${m.session_id}:${m.message_id}`;
      const stored = storedRows.get(m.session_id)!;
      const id = stored.has(scopedId) || (!stored.has(m.message_id) && inAnySession.get([m.message_id])) ? scopedId : m.message_id;
      const existing = stored.get(id);
      // The first of two entries with one id counts, as for an insert.
      const corrects = correct && existing !== undefined && !seen.has(id)
        && d.get('SELECT 1 FROM messages WHERE message_id = ? AND message_text != ?', [id, m.message_text]) !== undefined;
      seen.add(id);
      let sequence = m.message_seq;
      if (partialSessions.has(m.session_id)) {
        sequence = existing ?? partialSessions.get(m.session_id)! + 1;
        partialSessions.set(m.session_id, Math.max(partialSessions.get(m.session_id)!, sequence));
      }
      // Equivalent to the old `EXISTS(seq >= sequence)` probe: a stored row at
      // or after this sequence exists iff the session's max reaches it.
      const insertsPredecessor = existing === undefined && sequence <= (maxStoredSeq.get(m.session_id) ?? -1);
      if ((existing !== undefined && existing !== sequence) || insertsPredecessor || corrects) {
        // Renumber old filtered-basis rows on every reingest. Their adjacency
        // vectors are stale; invalidate the entire session atomically.
        if (!invalidatedSessions.has(m.session_id)) {
          d.run('DELETE FROM message_vectors WHERE message_id IN (SELECT message_id FROM messages WHERE session_id = ?)', [m.session_id]);
          invalidatedSessions.add(m.session_id);
        }
        d.run('UPDATE messages SET message_seq = ? WHERE message_id = ? AND session_id = ?', [sequence, id, m.session_id]);
        if (corrects) {
          inserted += (d.run('UPDATE messages SET message_text = ?, message_role = ?, created_at = ? WHERE message_id = ?',
            [m.message_text, m.message_role, m.created_at, id]) as { changes: number }).changes;
        }
      }
      maxStoredSeq.set(m.session_id, Math.max(maxStoredSeq.get(m.session_id) ?? -1, sequence));
      if (existing !== undefined) {
        stored.set(id, sequence);
        continue;
      }
      const { changes } = stmt.run([
        id,
        m.session_id,
        sequence,
        m.message_text,
        m.project_id,
        m.created_at,
        m.message_role,
        m.retrieval_class ?? 'hot',
        m.project_key ?? null,
      ]) as { changes: number };
      if (changes) stored.set(id, sequence); // SQLite refuses a row without a time
      inserted += changes;
    }
    for (const sid of invalidatedSessions) requeueSession(d, sid);

    if (opts?.provenance) {
      const p = opts.provenance;
      d.run(
        `INSERT INTO session_provenance
           (session_id, vendor, kind, parent_session_id, agent_depth, agent_meta, transcript_path, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           vendor = excluded.vendor,
           kind = excluded.kind,
           parent_session_id = COALESCE(excluded.parent_session_id, session_provenance.parent_session_id),
           agent_depth = COALESCE(excluded.agent_depth, session_provenance.agent_depth),
           agent_meta = COALESCE(excluded.agent_meta, session_provenance.agent_meta),
           transcript_path = COALESCE(excluded.transcript_path, session_provenance.transcript_path),
           updated_at = excluded.updated_at`,
        [
          p.sessionId, p.vendor, p.kind, p.parentSessionId, p.agentDepth,
          p.agentMeta ? JSON.stringify(p.agentMeta) : null,
          p.transcriptPath, Date.now(),
        ],
      );

      if (p.kind === 'agent') {
        // Reconcile: any rows this session already has (from an earlier
        // hot-classified ingest) go cold, and their vectors are removed.
        // The four-state UPDATE trigger drops them from the FTS index.
        d.run(
          `UPDATE messages SET retrieval_class = 'agent'
           WHERE session_id = ? AND retrieval_class != 'agent'`,
          [p.sessionId],
        );
        d.run(
          `DELETE FROM message_vectors WHERE message_id IN
           (SELECT message_id FROM messages WHERE session_id = ?)`,
          [p.sessionId],
        );
      }
    }

    if (opts?.adopt) {
      const { sessionId, projectKey, projectId } = opts.adopt;
      if (projectKey !== null) {
        d.run('UPDATE messages SET project_key = ? WHERE session_id = ? AND project_key IS NULL', [projectKey, sessionId]);
      }
      if (projectId !== null && projectId !== '') {
        d.run("UPDATE messages SET project_id = ? WHERE session_id = ? AND (project_id IS NULL OR project_id = '')", [projectId, sessionId]);
      }
    }

    for (const a of opts?.aliases ?? []) {
      d.run(
        `INSERT OR REPLACE INTO session_aliases (alias_id, session_id, source, created_at)
         VALUES (?, ?, ?, ?)`,
        [a.aliasId, a.sessionId, a.source, Date.now()],
      );
    }

    d.exec('COMMIT');
    return inserted;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

/** The collision guards ask before they read. This one asks under the write lock. */
function assertSameMachine(d: RecallDb, sessionId: string, mirror: string): void {
  const row = d.get('SELECT transcript_path FROM session_provenance WHERE session_id = ?', [sessionId]) as { transcript_path: string | null } | undefined;
  if (row?.transcript_path && !row.transcript_path.startsWith(mirrorHostRoot(mirror) ?? '')) {
    throw new Error(`session ${sessionId} belongs to another machine: ${row.transcript_path}`);
  }
}

/**
 * Delete all messages for a session.
 * FTS5 sync triggers fire automatically on delete.
 */
export function deleteSessionMessages(sessionId: string): void {
  try {
    const d = db();
    // Delete vectors explicitly — belt-and-suspenders with v15 CASCADE constraint
    d.run(
      `DELETE FROM message_vectors WHERE message_id IN
       (SELECT message_id FROM messages WHERE session_id = ?)`,
      [sessionId],
    );
    d.run('DELETE FROM messages WHERE session_id = ?', [sessionId]);
  } catch {
    // Non-fatal — recall is an optimization layer
  }
}

// ============================================================================
// Read Functions
// ============================================================================

/**
 * Full-text search across message content using FTS5 BM25 ranking.
 * Optionally scoped to a project by project_id.
 * Returns matching messages with relevance rank and match snippets.
 */
/** Search result: core message fields plus FTS5 rank and snippet. */
export type MessageSearchResult = Pick<MessageRecord, 'message_id' | 'session_id' | 'message_seq' | 'project_id' | 'created_at' | 'message_role'> & {
  rank: number;
  match_snippet: string;
  message_preview: string;
  truncated: boolean;
};

/** Metadata envelope returned alongside search results. */
export interface MessageSearchMeta {
  total_matches: number;
  /** Per-session hit counts across the entire result set (not just the returned page). */
  session_hits: Record<string, number>;
}

export function vendorScopeSql(vendor: TranscriptVendor, params: (string | number)[]): string {
  params.push(vendor);
  return 'm.session_id IN (SELECT session_id FROM session_provenance WHERE vendor = ?)';
}

/**
 * The project-scope predicate, shared by all five filter sites (spec §4.4, S3).
 *
 * Returns a BARE predicate — no leading/trailing `AND`, no surrounding spaces —
 * and pushes its binds onto `params` in the order they appear. Empty string
 * when there is nothing to scope by (`--all`), so the caller can skip it.
 *
 * The OR form covers rows a key alone would miss: rows written by an older
 * binary, rows not yet re-keyed, transcripts with no cwd, and mixed-case
 * Windows `project_id` values (normalizePath lowercases only the drive letter).
 */
export function projectScopeSql(
  alias: string | null,
  projectId: string | undefined,
  projectKey: string | undefined,
  params: (string | number)[],
): string {
  const p = alias ? `${alias}.project_id` : 'project_id';
  const k = alias ? `${alias}.project_key` : 'project_key';
  if (projectKey && projectId) {
    params.push(projectKey, projectId);
    return `(${k} = ? OR ${p} = ?)`;
  }
  if (projectId) {
    params.push(projectId);
    return `${p} = ?`;
  }
  if (projectKey) {
    params.push(projectKey);
    return `${k} = ?`;
  }
  return '';
}

export function searchMessagesFts(
  query: string,
  limit: number = 20,
  projectId?: string,
  sessionId?: string,
  excludeSessionId?: string,
  skipIdf?: boolean,
  projectKey?: string,
  createdFrom?: number,
  createdTo?: number,
  vendor?: TranscriptVendor,
): MessageSearchResult[] {
  try {
    const sanitized = sanitizeFts5Query(query, { skipIdf });
    if (!sanitized) return [];

    const params: (string | number)[] = [sanitized];
    let extraClauses = '';
    const scope = projectScopeSql('m', projectId, projectKey, params);
    if (scope) extraClauses += 'AND ' + scope + ' ';
    if (vendor) extraClauses += 'AND ' + vendorScopeSql(vendor, params) + ' ';
    if (sessionId) {
      extraClauses += 'AND m.session_id = ? ';
      params.push(sessionId);
    }
    if (excludeSessionId) {
      extraClauses += 'AND m.session_id != ? ';
      params.push(excludeSessionId);
    }
    if (createdFrom !== undefined) {
      extraClauses += 'AND m.created_at >= ? ';
      params.push(createdFrom);
    }
    if (createdTo !== undefined) {
      extraClauses += 'AND m.created_at <= ? ';
      params.push(createdTo);
    }
    params.push(limit);

    const MAX_PREVIEW = 400;
    // retrieval_class filter is defense-in-depth: the FTS index is already
    // hot-only (filtered external-content view), but stale or partially
    // migrated index state must never leak agent rows into results.
    const rows = db().all(
      `SELECT m.message_id, m.session_id, m.message_seq,
              m.project_id, m.created_at, m.message_role, f.rank,
              snippet(messages_fts, 0, '>>>', '<<<', '...', 64) as match_snippet,
              SUBSTR(m.message_text, 1, ${MAX_PREVIEW + 1}) as message_preview_raw
       FROM messages_fts f
       CROSS JOIN messages m ON m.rowid = f.rowid
       WHERE messages_fts MATCH ?
         AND m.retrieval_class = 'hot'
         ${extraClauses}
       ORDER BY f.rank
       LIMIT ?`,
      params,
    );
    return rows.map((r) => {
      const row = r as Record<string, unknown>;
      const raw = row.message_preview_raw as string;
      const truncated = raw.length > MAX_PREVIEW;
      return {
        message_id: row.message_id as string,
        session_id: row.session_id as string,
        message_seq: row.message_seq as number,
        project_id: (row.project_id as string) ?? null,
        created_at: row.created_at as number,
        message_role: (row.message_role as string) ?? null,
        rank: row.rank as number,
        match_snippet: row.match_snippet as string,
        message_preview: truncated ? raw.slice(0, MAX_PREVIEW) : raw,
        truncated,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Return total match count and per-session hit distribution for an FTS5 query.
 * Runs a lightweight GROUP BY query — no message content fetched.
 */
export function searchMessagesFtsMeta(
  query: string,
  projectId?: string,
  sessionId?: string,
  excludeSessionId?: string,
  projectKey?: string,
): MessageSearchMeta {
  try {
    const sanitized = sanitizeFts5Query(query);
    if (!sanitized) return { total_matches: 0, session_hits: {} };

    const params: (string | number)[] = [sanitized];
    let extraClauses = '';
    const scope = projectScopeSql('m', projectId, projectKey, params);
    if (scope) extraClauses += 'AND ' + scope + ' ';
    if (sessionId) {
      extraClauses += 'AND m.session_id = ? ';
      params.push(sessionId);
    }
    if (excludeSessionId) {
      extraClauses += 'AND m.session_id != ? ';
      params.push(excludeSessionId);
    }

    const rows = db().all(
      `SELECT m.session_id, COUNT(*) as hit_count
       FROM messages_fts f
       CROSS JOIN messages m ON m.rowid = f.rowid
       WHERE messages_fts MATCH ?
         AND m.retrieval_class = 'hot'
         ${extraClauses}
       GROUP BY m.session_id`,
      params,
    );

    const session_hits: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      const row = r as Record<string, unknown>;
      const sid = row.session_id as string;
      const count = row.hit_count as number;
      session_hits[sid] = count;
      total += count;
    }
    return { total_matches: total, session_hits };
  } catch {
    return { total_matches: 0, session_hits: {} };
  }
}

/**
 * Check if a session already has messages indexed.
 * Used to skip already-processed sessions during batch ingestion.
 */
export function hasSessionMessages(sessionId: string): boolean {
  try {
    const row = db().get(
      'SELECT 1 FROM messages WHERE session_id = ? LIMIT 1',
      [sessionId],
    );
    return row != null;
  } catch {
    return false;
  }
}

/**
 * Get a single message by session ID and message UUID.
 */
export function getMessageByUuid(sessionId: string, messageId: string): MessageRecord | null {
  try {
    const row = db().get(
      `SELECT message_id, session_id, message_seq, message_text, project_id, created_at, message_role
       FROM messages WHERE session_id = ? AND message_id IN (?, ?)`,
      [sessionId, messageId, `session:${sessionId}:${messageId}`],
    );
    if (!row) return null;
    return rowToMessage(row);
  } catch {
    return null;
  }
}

/**
 * Get adjacent messages by session ID and message_seq range.
 * Used by readMessageTurn to fetch a turn pair without loading the full transcript.
 * @param window — number of messages to include on each side of the target (default 1)
 */
export function getAdjacentMessages(
  sessionId: string,
  messageSeq: number,
  window: number = 1,
): MessageRecord[] {
  try {
    const rows = db().all(
      `SELECT message_id, session_id, message_seq, message_text, project_id, created_at, message_role
       FROM messages
       WHERE session_id = ? AND message_seq BETWEEN ? AND ?
       ORDER BY message_seq ASC`,
      [sessionId, Math.max(0, messageSeq - window), messageSeq + window],
    );
    return rows.map(rowToMessage);
  } catch {
    return [];
  }
}

/**
 * Regex search over message_text. Fetches messages (optionally scoped to a
 * session or project) and filters with a JS RegExp. Returns matching messages
 * with a short context snippet around the match.
 *
 * This complements FTS5: FTS5 finds keywords fast via index; grep finds
 * patterns, substrings, and near-matches by scanning the actual text.
 */
export interface GrepMatch {
  session_id: string;
  message_id: string;
  message_seq: number;
  /** The matched substring plus ~80 chars of surrounding context. */
  match_context: string;
  created_at: number;
  message_role: string | null;
}

export function grepMessages(
  pattern: string,
  limit: number = 20,
  sessionId?: string,
  projectId?: string,
  excludeSessionId?: string,
  projectKey?: string,
): GrepMatch[] {
  try {
    let re: RegExp;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      // Invalid regex — fall back to literal substring
      re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    }

    // Fetch candidate messages — session-scoped is fast, cross-session uses a limit.
    // Unscoped/default grep is HOT-only (agent leaves are excluded from default
    // retrieval); an explicit session-scoped grep is direct inspection and
    // includes all classes.
    const params: (string | number)[] = [];
    let where = sessionId ? 'WHERE 1=1' : `WHERE retrieval_class = 'hot'`;
    if (sessionId) {
      where += ' AND session_id = ?';
      params.push(sessionId);
    }
    const scope = projectScopeSql(null, projectId, projectKey, params);
    if (scope) where += ' AND ' + scope;
    if (excludeSessionId) {
      where += ' AND session_id != ?';
      params.push(excludeSessionId);
    }
    // When scanning cross-session, cap the scan set to avoid reading the entire DB.
    // Ordered by created_at DESC so we search recent messages first.
    const scanLimit = sessionId ? 10000 : 2000;
    params.push(scanLimit);

    const rows = db().all(
      `SELECT message_id, session_id, message_seq, message_text, created_at, message_role
       FROM messages ${where}
       ORDER BY created_at DESC
       LIMIT ?`,
      params,
    );

    const results: GrepMatch[] = [];
    for (const r of rows) {
      if (results.length >= limit) break;
      const row = r as Record<string, unknown>;
      const text = row.message_text as string;
      const match = re.exec(text);
      if (!match) continue;

      // Extract ~80 chars of context around the match
      const start = Math.max(0, match.index - 40);
      const end = Math.min(text.length, match.index + match[0].length + 40);
      const context = (start > 0 ? '...' : '') +
        text.slice(start, end) +
        (end < text.length ? '...' : '');

      results.push({
        session_id: row.session_id as string,
        message_id: row.message_id as string,
        message_seq: row.message_seq as number,
        match_context: context,
        created_at: row.created_at as number,
        message_role: (row.message_role as string) ?? null,
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Read sequential messages from a session with offset/limit pagination.
 * Returns messages in chronological order with a pagination footer.
 */
export interface SessionPage {
  messages: Array<{
    message_seq: number;
    message_id: string;
    text: string;
    role?: string;
    created_at?: number;
  }>;
  session_id: string;
  total_messages: number;
  showing_offset: number;
  showing_count: number;
  has_more: boolean;
}

export function readSessionMessages(
  sessionId: string,
  offset: number = 0,
  limit: number = 10,
  reverse: boolean = false,
): SessionPage | null {
  try {
    const totalRow = db().get(
      'SELECT COUNT(*) as cnt FROM messages WHERE session_id = ?',
      [sessionId],
    );
    const total = totalRow ? (totalRow as Record<string, unknown>).cnt as number : 0;
    if (total === 0) return null;

    const rows = db().all(
      `SELECT message_id, message_seq, message_text, message_role, created_at
       FROM messages
       WHERE session_id = ?
       ORDER BY message_seq ${reverse ? 'DESC' : 'ASC'}
       LIMIT ? OFFSET ?`,
      [sessionId, limit, offset],
    );

    const messages = rows.map(r => {
      const row = r as Record<string, unknown>;
      return {
        message_seq: row.message_seq as number,
        message_id: row.message_id as string,
        text: row.message_text as string,
        role: (row.message_role as string) ?? undefined,
        created_at: (row.created_at as number) ?? undefined,
      };
    });

    return {
      messages,
      session_id: sessionId,
      total_messages: total,
      showing_offset: offset,
      showing_count: messages.length,
      has_more: offset + messages.length < total,
    };
  } catch {
    return null;
  }
}

/**
 * Count total messages in a session. Used for "showing N of M" metadata.
 */
export function getSessionMessageCount(sessionId: string): number {
  try {
    const row = db().get(
      'SELECT COUNT(*) as cnt FROM messages WHERE session_id = ?',
      [sessionId],
    );
    return row ? (row as Record<string, unknown>).cnt as number : 0;
  } catch {
    return 0;
  }
}

// ============================================================================
// Vector Write Functions
// ============================================================================

/** A single message vector record for batch insert. */
export interface MessageVectorRecord {
  messageId: string;
  embeddingQ8: Int8Array;
  norm: number;
  quantScale: number;
  /** What was embedded (`UnembeddedMessage.embed_text`). The vector is written
   *  only if the message still has this input. */
  input?: string;
}

/**
 * Batch-insert message vectors into the message_vectors table.
 * Uses INSERT OR REPLACE so re-embedding overwrites previous vectors.
 *
 * HOT-GUARDED WRITE: the insert resolves the row's retrieval_class inside the
 * same BEGIN IMMEDIATE as the write. Filtering only the SELECT side would
 * leave a resurrection window — a background drain can select a row while it
 * is still 'hot', spend minutes embedding it, and land the vector AFTER a
 * migration reclassified the row to 'agent' and purged its vectors. This
 * guard is always-on and does not depend on cross-process migration timing.
 *
 * INPUT-GUARDED too, for the same window: a forced re-ingest can replace the
 * text, or a late turn the context, while the embedder works on the old one.
 * That vector is refused and the message stays queued with its new input.
 *
 * @returns Number of vectors that were not refused.
 */
export function insertMessageVectors(records: MessageVectorRecord[]): number {
  if (records.length === 0) return 0;

  ensureDir();
  const d = db();

  // BEGIN IMMEDIATE (not deferred): take the write lock up front so a
  // contended writer WAITS on busy_timeout and serializes. A deferred BEGIN
  // opens a read snapshot first, and the later read→write upgrade throws
  // SQLITE_BUSY_SNAPSHOT the busy handler can't wait on — the exact "database
  // is locked" the WAL migration must eliminate for concurrent Stop hooks.
  d.exec('BEGIN IMMEDIATE');
  try {
    const stmt = d.prepare(
      `INSERT OR REPLACE INTO message_vectors
       (message_id, embedding_q8, norm, quant_scale, embed_version)
       SELECT m.message_id, ?, ?, ?, ?
       FROM messages m
       WHERE m.message_id = ? AND m.retrieval_class = 'hot'`,
    );
    const inputs = new Map(loadEmbedInputs(records.map(r => r.messageId)).map(m => [m.message_id, m.embed_text]));
    const valid = records.filter(r => r.input === undefined || r.input === inputs.get(r.messageId));
    for (const r of valid) {
      stmt.run([
        Buffer.from(r.embeddingQ8.buffer, r.embeddingQ8.byteOffset, r.embeddingQ8.byteLength),
        r.norm,
        r.quantScale,
        EMBED_VERSION,
        r.messageId,
      ]);
    }
    dequeueEmbedded(d, valid.map(r => r.messageId));
    d.exec('COMMIT');
    return valid.length;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

// ============================================================================
// Vector Read Functions
// ============================================================================

/**
 * Check if a session already has vectors in message_vectors.
 * Used by the backfill CLI to skip already-processed sessions.
 */
export function hasSessionVectors(sessionId: string): boolean {
  try {
    const row = db().get(
      `SELECT 1 FROM message_vectors mv
       JOIN messages m ON m.message_id = mv.message_id
       WHERE m.session_id = ? LIMIT 1`,
      [sessionId],
    );
    return row != null;
  } catch {
    return false;
  }
}

/**
 * Per-version coverage of the vector table, for the embed-version migration.
 *
 * Counts vector ROWS by embed_version — distinct from getEmbeddingGapStats(),
 * which counts message-level embed gaps. dualPathSearch reads this once per
 * search to decide whether to engage tolerant transitional scoring (coverage
 * < 0.95), and `recall status` reports it so an in-progress re-embed is visible
 * instead of silently blacking out semantic search.
 */
export interface EmbedVersionStats {
  total: number;    // rows in message_vectors
  current: number;  // rows at EMBED_VERSION
  stale: number;    // total - current
  coverage: number; // current/total; 1 when total === 0
}

export function getEmbedVersionStats(): EmbedVersionStats {
  try {
    // SUM over zero rows returns NULL in SQLite → COALESCE (and the defensive ??)
    // keep `current` numeric so the arithmetic below never yields NaN.
    // Hot-only denominator: this coverage drives tolerant semantic-search mode
    // and the reported migration progress — a stray agent vector (stale or
    // partially migrated state) must not distort either.
    const row = db().get(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN mv.embed_version = ? THEN 1 ELSE 0 END), 0) AS current
       FROM message_vectors mv
       JOIN messages m ON m.message_id = mv.message_id
       WHERE m.retrieval_class = 'hot'`,
      [EMBED_VERSION],
    ) as Record<string, unknown> | undefined;
    const total = row ? (row.total as number) : 0;
    const current = row ? ((row.current as number) ?? 0) : 0;
    const stale = total - current;
    const coverage = total === 0 ? 1 : current / total;
    return { total, current, stale, coverage };
  } catch {
    // Fail safe to coverage 1 → hard filter → unchanged behavior.
    return { total: 0, current: 0, stale: 0, coverage: 1 };
  }
}

/** Literal version and `!=`: only so can SQLite use idx_message_vectors_stale_v3 (db.ts). */
export const STALE_VECTOR_SQL = `SELECT 1 FROM message_vectors WHERE embed_version != ${EMBED_VERSION} LIMIT 1`;

/**
 * `getEmbedVersionStats().coverage` for the search path, without its join.
 *
 * When no vector at all is stale, every hot subset is fully current, so the
 * answer is exactly 1. The join runs only while a stale vector exists.
 */
export function getEmbedCoverage(): number {
  try {
    const stale = db().get(STALE_VECTOR_SQL);
    return stale ? getEmbedVersionStats().coverage : 1;
  } catch {
    return 1; // same fail-safe as getEmbedVersionStats
  }
}

const VECTOR_PAGE = 512;

/**
 * All current vectors, in pages, without a look at `messages`. Rowid order: it
 * decides between equal scores, and it is the order of the joined scan. The
 * caller holds a savepoint, so that all pages come from one snapshot.
 */
function* currentVectorPages(): Generator<Array<Record<string, unknown>>> {
  const page = db().prepare(
    `SELECT rowid AS id, message_id, embedding_q8, norm, quant_scale FROM message_vectors
     WHERE rowid > ? AND embed_version = ? ORDER BY rowid LIMIT ${VECTOR_PAGE}`,
  );
  for (let after = 0; ;) {
    const rows = page.all([after, EMBED_VERSION]) as Array<Record<string, unknown>>;
    yield rows;
    if (rows.length < VECTOR_PAGE) return;
    after = rows[rows.length - 1]!.id as number;
  }
}

/**
 * Semantic search over message_vectors using brute-force q8 dot product.
 *
 * Streams the vectors, keeps only the top-N by approximate cosine similarity
 * (q8 dot product), then reads metadata and preview text for those N rows.
 * Loading metadata for every scanned row cost 1.9 GB and 8 s at 742K vectors.
 * Optionally scoped by project or session.
 *
 * `opts.tolerant` selects the version-filtering mode (default false → hard
 * filter). dualPathSearch derives it from migration coverage; see the scan below.
 */
export function searchMessagesSemantic(
  queryQ8: Int8Array,
  queryNorm: number,
  queryScale: number,
  opts?: { limit?: number; projectId?: string; projectKey?: string; sessionId?: string; excludeSessionId?: string; tolerant?: boolean; vendor?: TranscriptVendor; createdFrom?: number; createdTo?: number },
): MessageSearchResult[] {
  let snapshotOpen = false;
  try {
    const limit = opts?.limit ?? 20;

    // Push project/session filters to SQL to avoid loading unnecessary vectors.
    // retrieval_class filter is defense-in-depth: agent rows never have
    // vectors (write guard + migration purge), but a stale one must not score.
    const params: (string | number)[] = [];
    let filterClauses = ` AND m.retrieval_class = 'hot'`;
    const scope = projectScopeSql('m', opts?.projectId, opts?.projectKey, params);
    if (scope) filterClauses += ' AND ' + scope;
    if (opts?.vendor) filterClauses += ' AND ' + vendorScopeSql(opts.vendor, params);
    if (opts?.sessionId) {
      filterClauses += ' AND m.session_id = ?';
      params.push(opts.sessionId);
    }
    if (opts?.excludeSessionId) {
      filterClauses += ' AND m.session_id != ?';
      params.push(opts.excludeSessionId);
    }

    if (opts?.createdFrom !== undefined) {
      filterClauses += ' AND m.created_at >= ?';
      params.push(opts.createdFrom);
    }
    if (opts?.createdTo !== undefined) {
      filterClauses += ' AND m.created_at <= ?';
      params.push(opts.createdTo);
    }

    // Version filtering has two modes, keyed by migration coverage. dualPathSearch
    // computes coverage via getEmbedVersionStats() and passes `tolerant`:
    //   - Default (hard filter): only score current-version vectors. The query is
    //     QUERY_PREFIX-prefixed, so only DOC_PREFIX-prefixed (current-version) doc
    //     vectors are strictly comparable; legacy bare vectors are excluded (still
    //     reachable via FTS, fused by RRF).
    //   - Tolerant (coverage < 0.95, mid-migration): also score stale-version
    //     vectors so semantic search stays alive during a re-embed instead of going
    //     dark. Cross-version scoring is degraded-but-present (the prefix change was
    //     R@5-neutral on LoCoMo); the scan-loop dim guard below skips any vector
    //     whose length differs from the query's, so a future dimension bump can
    //     never corrupt a score.
    const versionClause = opts?.tolerant ? '' : ' AND mv.embed_version = ?';
    // Without a scope nearly every vector passes the filters, so the scan reads
    // the vectors alone and looks up only those that can win. Any other scope,
    // and tolerant mode, keep the join: another plan would change the order of
    // equal scores.
    const wholeTable = !opts?.tolerant && !scope && !opts?.vendor && !opts?.sessionId
      && opts?.createdFrom === undefined && opts?.createdTo === undefined;

    // One snapshot for both reads: a concurrent delete or re-embed between the
    // scan and the detail lookups must not lose or alter a winner.
    db().exec('SAVEPOINT semantic_scan');
    snapshotOpen = true;

    const batches: Iterable<Iterable<unknown>> = wholeTable ? currentVectorPages() : [db().prepare(
      `SELECT mv.message_id, mv.embedding_q8, mv.norm, mv.quant_scale
       FROM message_vectors mv
       JOIN messages m ON m.message_id = mv.message_id
       WHERE 1=1${filterClauses}${versionClause}`,
    ).iterate(opts?.tolerant ? params : [...params, EMBED_VERSION])];
    const passesFilters = wholeTable
      ? db().prepare(`SELECT 1 FROM messages m WHERE m.message_id = ?${filterClauses}`)
      : null;

    // Brute-force q8 dot product scan over filtered vectors
    const MAX_PREVIEW = 400;
    const best = new TopN<string>(limit);

    for (const batch of batches) for (const r of batch) {
      const row = r as Record<string, unknown>;

      const storedNorm = row.norm as number;
      if (storedNorm === 0 || queryNorm === 0) continue;

      const storedQ8Buf = row.embedding_q8 as Buffer;
      // Dimension guard (applied unconditionally; a no-op in hard mode since
      // current-version vectors always match the query dimension). A stale vector
      // from a prior model/version could differ in length: dotProductQ8 iterates
      // queryQ8.length and reading past a shorter stored vector yields a NaN score
      // that silently corrupts ranking (it does not throw). Skip any mismatch.
      if (storedQ8Buf.byteLength !== queryQ8.byteLength) continue;
      const storedQ8 = new Int8Array(
        storedQ8Buf.buffer,
        storedQ8Buf.byteOffset,
        storedQ8Buf.byteLength,
      );
      const storedScale = row.quant_scale as number;

      const dotRaw = dotProductQ8(queryQ8, storedQ8);
      const approxCosine = (dotRaw * queryScale * storedScale) / (queryNorm * storedNorm);

      if (best.rejects(approxCosine)) continue;
      if (passesFilters && !passesFilters.get([row.message_id, ...params])) continue;
      best.add(row.message_id as string, approxCosine);
    }

    const detail = db().prepare(
      `SELECT m.message_id, m.session_id, m.message_seq, m.project_id, m.created_at, m.message_role,
              SUBSTR(m.message_text, 1, ${MAX_PREVIEW + 1}) as message_preview_raw
       FROM messages m
       WHERE m.message_id = ?`,
    );
    const topN = best.ranked().map(({ item, score }) => ({
      row: detail.get([item]) as Record<string, unknown>,
      score,
    }));

    return topN.map(({ row, score }) => {
      const raw = row.message_preview_raw as string;
      const truncated = raw.length > MAX_PREVIEW;
      return {
        message_id: row.message_id as string,
        session_id: row.session_id as string,
        message_seq: row.message_seq as number,
        project_id: (row.project_id as string) ?? null,
        created_at: row.created_at as number,
        message_role: (row.message_role as string) ?? null,
        rank: -score, // negative so lower = better (matches FTS5 convention)
        match_snippet: '',
        message_preview: truncated ? raw.slice(0, MAX_PREVIEW) : raw,
        truncated,
      };
    });
  } catch {
    return [];
  } finally {
    if (snapshotOpen) {
      // SQLite rolls back by itself on out-of-memory or I/O errors and drops
      // the savepoint; the caller must still get the empty-result fallback.
      try { db().exec('RELEASE semantic_scan'); } catch { /* already gone */ }
    }
  }
}

// ============================================================================
// Catch-up / Gap Detection
// ============================================================================

/**
 * Return all session IDs that already have messages in the FTS5 index.
 * Used for batch checking during catch-up (avoids N+1 hasSessionMessages calls).
 */
export function getIndexedSessionIds(): Set<string> {
  try {
    const rows = db().all(
      'SELECT DISTINCT session_id FROM messages',
    ) as Array<Record<string, unknown>>;
    return new Set(rows.map(r => r.session_id as string));
  } catch {
    return new Set();
  }
}

/**
 * Count total indexed messages and messages without embedding vectors.
 * Returns { totalMessages, gapCount } where gapCount is the number of
 * messages that need embedding.
 */
export function getEmbeddingGapStats(): { totalMessages: number; gapCount: number } {
  try {
    // HOT-only: agent rows are never embedded, so they must not count toward
    // the gap (or the total the gap is judged against).
    const row = db().get(
      `SELECT COUNT(*) as total, SUM(${NEEDS_VECTOR_SQL}) as gap
       FROM messages m WHERE m.message_text != '' AND m.retrieval_class = 'hot'`,
    ) as Record<string, unknown> | undefined;
    return {
      totalMessages: row ? (row.total as number) : 0,
      gapCount: row ? (row.gap as number) : 0,
    };
  } catch {
    return { totalMessages: 0, gapCount: 0 };
  }
}

/**
 * Return session IDs that have messages without embedding vectors.
 * Ordered by most recent messages first.
 */
export function getSessionsWithEmbeddingGap(): string[] {
  try {
    const rows = db().all(
      `SELECT DISTINCT m.session_id FROM messages m
       WHERE ${NEEDS_VECTOR_SQL}
       ORDER BY m.created_at DESC`,
    ) as Array<Record<string, unknown>>;
    return rows.map(r => r.session_id as string);
  } catch {
    return [];
  }
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Infer message role from stored `message_role` with seq-parity fallback
 * for pre-v16 rows that haven't been backfilled yet.
 */
export function inferRole(role: string | null | undefined, seq: number): 'user' | 'assistant' {
  if (role === 'user' || role === 'assistant') return role;
  return seq % 2 === 0 ? 'user' : 'assistant';
}

function rowToMessage(row: Record<string, unknown>): MessageRecord {
  return {
    message_id: row.message_id as string,
    session_id: row.session_id as string,
    message_seq: row.message_seq as number,
    message_text: row.message_text as string,
    project_id: (row.project_id as string) ?? null,
    created_at: row.created_at as number,
    message_role: (row.message_role as string) ?? null,
  };
}
