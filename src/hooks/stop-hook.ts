/**
 * Stop Hook — Claude Code / Codex / Gemini Stop event entry point.
 *
 * Reads the Stop payload from stdin, resolves the finished transcript (including
 * Codex's separate SubagentStop transcript), and ingests its messages into the
 * FTS5 index.
 *
 * Discipline: this hook MUST exit 0. Exit 2 blocks the agent from stopping
 * (recall failure must never block the user's turn). Any error is logged
 * to ~/.recall/logs/stop-hook.log and swallowed.
 *
 * @module hooks/stop-hook
 */
import { ingestSessionMessages } from "../recall/message-ingest.js";
import { deriveProjectKey } from "../recall/project-key.js";
import { readSatelliteConfig } from "../installer/config.js";
import { getDb } from "../db.js";
import { binDir, dbPath, logsDir } from "../paths.js";
import { geminiConversationId, type TranscriptVendor } from "../recall/transcript-layout.js";
import { rootedTranscript, codexRoot, geminiRoot } from "../recall/transcript-roots.js";
import { requestScan } from "../recall/background-scan.js";
import { appendFileSync, mkdirSync, writeSync } from "fs";
import { spawn } from "child_process";
import { join } from "path";
import { setTimeout as delay } from "node:timers/promises";

/** SQLite can reject concurrent first-open WAL transitions without invoking
 * its busy handler. Retry those transient failures, with a strict bound. */
export async function retryBusyIngest<T extends { error?: string }>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await operation();
      if (attempt < 2 && result.error && /database is locked|SQLITE_BUSY/i.test(result.error)) {
        await delay(25 * (attempt + 1));
        continue;
      }
      return result;
    } catch (error) {
      if (attempt >= 2 || !/database is locked|SQLITE_BUSY/i.test(String(error))) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}

/**
 * Decide the vendor from a transcript path.
 *
 * Normalizes separators to forward slashes first so the `/.codex/` substring
 * test works regardless of native separator — on Windows-native the harness
 * supplies backslash paths (`C:\Users\..\.codex\sessions\..`), which would
 * otherwise misroute every Codex session to the Claude adapter. Mirrors the
 * normalization in src/url-path-resolver.ts.
 */
export function vendorForTranscript(
  transcriptPath: string,
  codexHome = codexRoot(),
): TranscriptVendor {
  if (geminiConversationId(transcriptPath)) return 'gemini';
  const p = transcriptPath.replace(/\\/g, '/');
  const root = codexHome?.replace(/\\/g, '/').replace(/\/$/, '');
  const underCodexHome = root ? p === root || p.startsWith(`${root}/`) : false;
  return p.includes("/.codex/") || underCodexHome ? "codex" : "claude";
}

export interface StopHookPayload {
  session_id?: string;
  transcript_path?: string | null;
  cwd?: string;
  stop_hook_active?: boolean;
  agent_id?: string;
  agent_transcript_path?: string | null;
}

// agy names the child directly. Translate to the existing SubagentStop shape
// at the boundary so local and satellite ingestion see identical evidence.
export function normalizeGeminiStop(data: Record<string, unknown>): StopHookPayload | null {
  const { conversationId, rootConversationId, transcriptPath, cwd } = data;
  if (typeof transcriptPath !== 'string' || typeof conversationId !== 'string' || !conversationId) return null;
  const path = rootedTranscript({ vendor: 'gemini', root: geminiRoot() }, transcriptPath, conversationId);
  if (geminiConversationId(path) !== conversationId) return null;
  const project = typeof cwd === 'string' ? { cwd } : {};
  if (typeof rootConversationId === 'string' && rootConversationId && rootConversationId !== conversationId) {
    return { session_id: rootConversationId, agent_transcript_path: path, ...project };
  }
  return { session_id: conversationId, transcript_path: path, ...project };
}

export interface IngestTarget {
  /** Session-id HINT only — canonical identity is resolved by the session
   *  classifier from the transcript's own session-meta/basename/provenance. */
  sessionId: string;
  transcriptPath: string;
  /** Classification evidence forwarded into the ingest. */
  hook: {
    payloadSessionId?: string;
    agentId?: string;
    isSubagent: boolean;
  };
}

/**
 * Resolve what to ingest from a Stop/SubagentStop payload.
 *
 * When `agent_transcript_path` is present the CHILD transcript is the target
 * and `payload.session_id` is the PARENT — it must NEVER be used as the
 * child's session id (the old code did exactly that when `agent_id` was
 * absent, stapling child messages onto the parent). The hint here is the
 * child transcript's basename; the classifier derives the canonical id from
 * the child's own session-meta (Codex) or agent-* name (Claude), and records
 * `agent_id` as an alias when it differs.
 */
export function resolveIngestTarget(payload: StopHookPayload): IngestTarget | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.agent_transcript_path != null && typeof payload.agent_transcript_path !== 'string') return null;
  if (payload.transcript_path != null && typeof payload.transcript_path !== 'string') return null;
  if (payload.session_id != null && typeof payload.session_id !== 'string') return null;
  if (payload.agent_id != null && typeof payload.agent_id !== 'string') return null;
  if (payload.agent_transcript_path) {
    const transcriptPath = payload.agent_transcript_path;
    const base = geminiConversationId(transcriptPath) ?? transcriptPath.replace(/\\/g, '/').split('/').pop()!.replace(/\.jsonl$/i, '');
    if (!base) return null;
    return {
      sessionId: base,
      transcriptPath,
      hook: {
        ...(payload.session_id ? { payloadSessionId: payload.session_id } : {}),
        ...(payload.agent_id ? { agentId: payload.agent_id } : {}),
        isSubagent: true,
      },
    };
  }
  if (!payload.session_id || !payload.transcript_path) return null;
  return {
    sessionId: payload.session_id,
    transcriptPath: payload.transcript_path,
    hook: { payloadSessionId: payload.session_id, isSubagent: false },
  };
}

/** Append a line to the stop-hook log, swallowing any error (must never throw). */
function logStopHook(line: string): void {
  try {
    mkdirSync(logsDir(), { recursive: true });
    appendFileSync(join(logsDir(), "stop-hook.log"), line);
  } catch {} // never let logging throw — must exit 0
}

async function runStopHook(): Promise<void> {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  let payload: StopHookPayload;
  try { payload = JSON.parse(data); } catch { process.exit(0); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) process.exit(0);
  if ('conversationId' in payload || 'hookEventName' in payload) {
    // agy requires a JSON object even on a no-op. Flush before any exit(0).
    writeSync(1, '{}\n');
    const normalized = normalizeGeminiStop(payload as Record<string, unknown>);
    if (!normalized) return;
    payload = normalized;
  }
  if (payload.stop_hook_active) process.exit(0); // recursion guard
  const target = resolveIngestTarget(payload);
  if (!target) process.exit(0);

  let ingestedClass: 'hot' | 'agent' | undefined;
  let ingestFailed = false;
  let canonicalId = target.sessionId;
  // L11: latched BEFORE the satellite spawn, so a synchronous spawn throw —
  // caught by the enclosing try — cannot fall through to the hub-only
  // embed-pending spawn below. A satellite has no database and no staged
  // embed-pending; that second spawn was pure churn at best.
  let satellite = false;
  try {
    // Satellite branch (spec §3.2, S6). FIRST statement inside the try, so a
    // synchronous config/spawn throw is still caught and the hook still exits
    // 0. This machine has no database: hand the transcript to a detached
    // push-pending and get out of the turn's way at once. Nothing below runs,
    // so `getDb` — and therefore any better_sqlite3.node dlopen — is never
    // reached on a satellite.
    const sat = readSatelliteConfig();
    if (sat) {
      satellite = true;
      spawn(process.execPath, [join(binDir(), "push-pending.js"), '--named', target.transcriptPath,
            '--hook', JSON.stringify(target.hook), '--cwd', payload.cwd ?? ''],
            { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      process.exit(0);
    }

    // 5000 ms busy_timeout for hook DB writes. The wasm-era 500 ms was a
    // contention dodge (its coarse mkdir lock blocked even readers); under real
    // WAL a writer never blocks a reader and short writes settle well inside
    // 5 s, so match db.ts's default. Inside the try so a DB open/init failure —
    // including a BindingLoadError or a pending-migration fail-closed throw —
    // is logged and swallowed: the hook must always exit 0 and never block the
    // user's turn (T1 re-ingests the gap after a migration completes).
    const vendor = vendorForTranscript(target.transcriptPath);

    const projectKey = payload.cwd ? (deriveProjectKey(payload.cwd).key ?? null) : undefined;
    const result = await retryBusyIngest(async () => {
      getDb(dbPath()).exec("PRAGMA busy_timeout = 5000;");
      return ingestSessionMessages(
      target.sessionId,
      target.transcriptPath,
      vendor,
      {
        projectId: payload.cwd ?? undefined,
        // Derive ONCE per turn (spec §4.2): two git spawns, ~4-7 ms. A throw
        // is caught by the enclosing try, so the hook still exits 0. A
        // transient failure becomes an explicit null — ingest must not repeat
        // the derivation that just failed.
        projectKey,
        hook: target.hook,
      },
      );
    });
    ingestedClass = result?.retrievalClass;
    canonicalId = result?.sessionId ?? target.sessionId;
    // ingestSessionMessages reports soft failures via { error } rather than
    // throwing — log those too, else they vanish silently.
    if (result?.error) {
      ingestFailed = true;
      logStopHook(
        `${new Date().toISOString()} ingest-failed sid=${target.sessionId} err=${result.error}\n`,
      );
    }
  } catch (e) {
    ingestFailed = true;
    logStopHook(
      `${new Date().toISOString()} ingest-failed sid=${target.sessionId} err=${(e as Error).message}\n`,
    );
  }

  // Detach an embed-pending child to vectorize anything still missing.
  // The lockfile inside the child guarantees at most one llama-server runs
  // across the host; siblings exit 0 silently when the lock is held.
  //
  // A subagent-only ingest must NOT spawn one: agent leaves create no
  // embedding-eligible gap (they are excluded from every gap selector), so a
  // SubagentStop child would be pure detached churn.
  if (!satellite && !target.hook.isSubagent && ingestedClass !== 'agent') {
    // No pre-spawn close here: this process holds a LIVE connection, whose
    // shared DMS lock denies the child the exclusive lock a wal-index reset
    // needs (db.ts closeDbBeforeChildSpawn). Closing would add a WAL
    // checkpoint and a re-open to every turn end.
    if (ingestFailed) requestScan(); // this turn is not in the index yet
    spawn(
      process.execPath,
      [join(binDir(), "embed-pending.js"), canonicalId],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    ).unref();
  }

  process.exit(0);
}

// Only consume stdin / exit when invoked as the Stop hook entry point. When the
// module is imported (e.g. unit tests for vendorForTranscript), the IIFE must
// NOT run — otherwise it would block on stdin and call process.exit. In the
// esbuild CJS bundle `require.main === module` is true only for the direct
// `node dist/stop-hook.js` invocation.
declare const require: NodeJS.Require | undefined;
declare const module: NodeJS.Module | undefined;
if (typeof require !== "undefined" && typeof module !== "undefined" && require.main === module) {
  void runStopHook().catch((error: unknown) => {
    logStopHook(`${new Date().toISOString()} hook-failed err=${String(error)}\n`);
    process.exit(0);
  });
}
