/**
 * Embed Queue — which messages wait for a vector.
 *
 * Looking for them in `messages` walks the whole table whenever fewer wait
 * than were asked for (65 s and 2.9 GB of reads at 1M messages). The
 * `embed_queue` table holds them instead, under two rules:
 *
 *   - Triggers add (db.ts). They see every write to `messages` and
 *     `message_vectors`, also one from an older binary or a daemon that still
 *     runs the previous code.
 *   - Only this module removes, and only a message that has its current vector
 *     or provably needs none.
 *
 * So the queue holds every message that needs a vector, and possibly a few
 * that do not; NEEDS_VECTOR_SQL decides when they are read. A full check over
 * all messages is the safety net. It also fills the queue of a database that
 * never had one, and after a change of EMBED_VERSION.
 *
 * @module recall/embed-queue
 */

import { getDb, type RecallDb } from '../db.js';
import { log } from '../log.js';
import { dbPath } from '../paths.js';
import { EMBED_VERSION, ENRICH_MAX_CHARS, buildEmbedText } from './embed-config.js';
import { exhaustedEmbedMessageIds } from './embed-failures.js';
import { isDue, pauseJob } from './periodic.js';

/** Floor for embedding a message by its OWN length. A short message below this is
 *  embedded ONLY if it is ENRICHABLE — i.e. it has a preceding turn whose context
 *  buildEmbedText prepends to give it semantic surface. A context-starved isolated
 *  fragment (short AND no preceding turn) is still skipped, so we never embed
 *  context-less trivia. */
const MIN_EMBED_CHARS = 50;

/**
 * True for a `messages` row `m` that needs a vector and has none of the current
 * version. The one definition for the queue, the full check and the gap
 * statistics; mirrored by the LoCoMo harness.
 *
 * HOT-only: agent rows are never embedded. The preceding turn is hot-scoped
 * too — embed inputs are built from hot context only.
 */
export const NEEDS_VECTOR_SQL = `(
  m.retrieval_class = 'hot'
  AND m.message_text != ''
  AND NOT EXISTS (SELECT 1 FROM message_vectors mv
                  WHERE mv.message_id = m.message_id AND mv.embed_version = ${EMBED_VERSION})
  AND (LENGTH(m.message_text) >= ${MIN_EMBED_CHARS} OR INSTR(m.message_text, char(0)) > 0
       OR EXISTS (SELECT 1 FROM messages p
                  WHERE p.session_id = m.session_id AND p.message_seq < m.message_seq AND p.retrieval_class = 'hot'))
)`;

/** Per version, so a new EMBED_VERSION makes the check due at once. */
const FULL_CHECK_JOB = `embed_queue_check_v${EMBED_VERSION}`;
const FULL_CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
/** Queue rows read at once, also for a caller that wants only one message. */
const MIN_PAGE = 100;
const MAX_PASSED = 2000;
/** Rows examined per statement of the full check. */
const FULL_CHECK_CHUNK = 5_000;

function db(): RecallDb {
  return getDb(dbPath());
}

// ============================================================================
// Writes — called inside the transaction that made them necessary
// ============================================================================

/**
 * Queue every hot message of a session. The triggers queue the row that was
 * written; a new preceding turn also makes OTHER short messages of its session
 * embeddable, and those may have left the queue before.
 */
export function requeueSession(d: RecallDb, sessionId: string): void {
  d.run(
    `INSERT OR IGNORE INTO embed_queue (message_id, created_at)
     SELECT message_id, created_at FROM messages WHERE session_id = ? AND retrieval_class = 'hot'`,
    [sessionId],
  );
}

/** Remove messages whose current vector was just written, in the same transaction. */
export function dequeueEmbedded(d: RecallDb, messageIds: string[]): void {
  d.run('DELETE FROM embed_queue WHERE message_id IN (SELECT value FROM json_each(?))', [JSON.stringify(messageIds)]);
}

// ============================================================================
// Read
// ============================================================================

export interface UnembeddedMessage {
  message_id: string;
  session_id: string;
  message_text: string;
  /** The embed INPUT: short messages get adjacency context prepended (see
   *  buildEmbedText); long messages equal message_text. Stored/FTS text unchanged. */
  embed_text: string;
}

/**
 * Fetch unembedded messages across all sessions, most recent first.
 * Skips messages that failed too often (embed-failures.ts) until they cool down.
 *
 * An empty queue is the moment for the full check, when one is due: waiting
 * messages never stand behind it, and "nothing waits" is never said on a queue
 * that was not checked. Throws when the database fails — an error must not look
 * like an empty queue.
 *
 * `maxChars` passes over longer messages (recall/embed-memory.ts), among the
 * newest MAX_PASSED only: a wait asks again and again.
 */
export function getUnembeddedMessages(limit: number, maxChars = Infinity): UnembeddedMessage[] {
  const waiting = readQueue(limit, maxChars);
  if (waiting.length > 0 || !isDue(db(), FULL_CHECK_JOB, FULL_CHECK_EVERY_MS)) return waiting;
  runFullCheck();
  return readQueue(limit, maxChars);
}

function readQueue(limit: number, maxChars: number): UnembeddedMessage[] {
  const exhausted = JSON.stringify(exhaustedEmbedMessageIds());
  let cursor: [number, string] = [Number.MAX_SAFE_INTEGER, ''];
  let mayDrop = true;
  let passed = 0;
  for (;;) {
    // LEFT JOIN: a queue row whose message is gone must be seen to be dropped.
    const page = db().all(
      `SELECT q.message_id, q.created_at, ${NEEDS_VECTOR_SQL} AS needs_vector, LENGTH(m.message_text) AS chars
       FROM embed_queue q LEFT JOIN messages m ON m.message_id = q.message_id
       WHERE (q.created_at, q.message_id) < (?, ?)
         AND q.message_id NOT IN (SELECT value FROM json_each(?))
       ORDER BY q.created_at DESC, q.message_id DESC
       LIMIT ?`,
      [...cursor, exhausted, Math.max(limit, MIN_PAGE)],
    ) as Array<{ message_id: string; created_at: number; needs_vector: number | null; chars: number | null }>;
    const last = page.at(-1);
    if (!last) return [];
    cursor = [last.created_at, last.message_id];

    const unneeded = page.filter(r => !r.needs_vector).map(r => r.message_id);
    if (unneeded.length > 0 && mayDrop) {
      // Only housekeeping: a busy database must not hide what waits behind
      // these rows, and what stays is passed over again by the next read.
      try { dropUnneeded(unneeded); } catch { mayDrop = false; }
    }
    const needed = page.filter(r => r.needs_vector);
    const short = needed.filter(r => (r.chars ?? 0) <= maxChars);
    const waiting = loadEmbedInputs(short.map(r => r.message_id));
    if (waiting.length > 0) return waiting.slice(0, limit);
    passed += needed.length;
    if (passed >= MAX_PASSED) return [];
  }
}

/**
 * The embed input of each hot message among `messageIds`, as it is NOW. The
 * preceding turn matters only to a message that buildEmbedText would enrich.
 */
export function loadEmbedInputs(messageIds: string[]): UnembeddedMessage[] {
  if (messageIds.length === 0) return [];
  const rows = db().all(
    `SELECT m.message_id, m.session_id, m.message_text,
       CASE WHEN LENGTH(m.message_text) < ${ENRICH_MAX_CHARS} THEN
         (SELECT p.message_text FROM messages p
           WHERE p.session_id = m.session_id AND p.message_seq < m.message_seq AND p.retrieval_class = 'hot'
           ORDER BY p.message_seq DESC LIMIT 1)
       END AS prev_text
     FROM messages m
     WHERE m.message_id IN (SELECT value FROM json_each(?)) AND m.retrieval_class = 'hot'
     ORDER BY m.created_at DESC`,
    [JSON.stringify(messageIds)],
  ) as Array<{ message_id: string; session_id: string; message_text: string; prev_text: string | null }>;
  return rows.map(({ message_id, session_id, message_text, prev_text }) => ({
    message_id, session_id, message_text, embed_text: buildEmbedText(message_text, prev_text),
  }));
}

/** Decides again under the write lock: a preceding turn may have come since the read. */
function dropUnneeded(messageIds: string[]): void {
  db().run(
    `DELETE FROM embed_queue
     WHERE message_id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.message_id = embed_queue.message_id AND ${NEEDS_VECTOR_SQL})`,
    [JSON.stringify(messageIds)],
  );
}

// ============================================================================
// Full check
// ============================================================================

/**
 * Search all messages for ones that need a vector and queue those that are
 * missing. The long part only reads and blocks nobody; a chunk takes the write
 * lock just for the rows it found.
 */
function runFullCheck(): void {
  const d = db();
  // Indexes alone answer "no vector at all", and only the vector rows can say
  // "old version". Neither touches the message text, which is most of the file.
  const candidates: number[] = [];
  const scan = d.prepare(
    `SELECT m.rowid AS id FROM messages m
     WHERE NOT EXISTS (SELECT 1 FROM message_vectors mv WHERE mv.message_id = m.message_id)
     UNION ALL
     SELECT m.rowid AS id FROM message_vectors mv CROSS JOIN messages m ON m.message_id = mv.message_id
     WHERE mv.embed_version != ${EMBED_VERSION}`,
  );
  for (const row of scan.iterate()) candidates.push((row as { id: number }).id);
  candidates.sort((a, b) => a - b); // file order: neighbours share pages

  const findMissing = d.prepare(
    `SELECT m.message_id FROM json_each(?) c CROSS JOIN messages m ON m.rowid = c.value
     WHERE ${NEEDS_VECTOR_SQL}
       AND NOT EXISTS (SELECT 1 FROM embed_queue q WHERE q.message_id = m.message_id)`,
  );
  let missing = 0;
  for (let i = 0; i < candidates.length; i += FULL_CHECK_CHUNK) {
    const found = findMissing.all([JSON.stringify(candidates.slice(i, i + FULL_CHECK_CHUNK))]) as Array<{ message_id: string }>;
    if (found.length === 0) continue;
    missing += found.length;
    // Through `messages` again: one that was deleted since the read must not come back.
    d.run(
      `INSERT OR IGNORE INTO embed_queue (message_id, created_at)
       SELECT message_id, created_at FROM messages WHERE message_id IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(found.map(r => r.message_id))],
    );
  }
  pauseJob(d, FULL_CHECK_JOB, FULL_CHECK_EVERY_MS);
  log({ source: 'recall:embed-queue', level: 'info', summary: `full check: ${missing} waiting messages were not in the queue` });
}
