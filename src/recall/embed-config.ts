/**
 * Embedding representation config — task prefixes + version stamp.
 *
 * nomic-embed-text-v1.5 requires task-instruction prefixes: documents are
 * embedded with DOC_PREFIX, queries with QUERY_PREFIX. EMBED_VERSION stamps
 * every stored vector; bump it whenever the embedding *input* representation
 * changes (model, prefix, pooling) so stale-version vectors are transparently
 * re-embedded by the normal sweep and excluded from scoring until then.
 *
 * Kept in its own dependency-free module so the store, ingest, and query
 * modules share one source of truth and the doc/query prefixes can never drift.
 */
export const DOC_PREFIX = 'search_document: ';
export const QUERY_PREFIX = 'search_query: ';
/**
 * 1 = legacy bare (pre-prefix) vectors. 2 = prefixed. Current = 3 (prefixed +
 * adjacency context-enriched embed input). Bumped whenever the embed *input*
 * representation changes so stale-version vectors are transparently re-embedded.
 * A bump also changes the schema (raise SCHEMA_VERSION in db.ts) and leaves the
 * index idx_message_vectors_stale_v<old> behind. Drop that one in the attended
 * install, never in ensureSchema: an older process would build it again.
 */
export const EMBED_VERSION = 3;

/** Messages shorter than this get adjacency context prepended to their embed input. */
export const ENRICH_MAX_CHARS = 200;
/** Max chars of preceding-turn context to prepend. */
export const ENRICH_PREV_CHARS = 512;
/** Separator between prepended context and the message's own text. */
export const ENRICH_SEP = '\n';

/** Build the embed INPUT for a message: prepend bounded preceding-turn context for
 *  short messages; long messages embed as-is. Never mutates stored/FTS text. */
export function buildEmbedText(messageText: string, prevText: string | null): string {
  messageText = messageText.replaceAll('\0', '');
  prevText = prevText?.replaceAll('\0', '') ?? null;
  if (messageText.length >= ENRICH_MAX_CHARS || !prevText) return messageText;
  return prevText.slice(-ENRICH_PREV_CHARS) + ENRICH_SEP + messageText;
}

/** Max characters to embed per message. Nomic's 8192 token context at ~1.9
 *  chars/token (worst case for dense code) = ~15,500 chars. 14,000 gives
 *  comfortable headroom (~7,400 tokens worst case). Exported so backfill
 *  scripts share the same limit — earlier versions had a stale 32K copy
 *  that produced >8192-token inputs on transcript-dense messages. */
export const MAX_EMBED_CHARS = 14_000;
