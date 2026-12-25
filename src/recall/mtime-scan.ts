/**
 * mtime-scan — T1/T2 shared module for steady-state catch-up.
 *
 * Walks the local transcript roots, compares (mtime, size) against
 * the `ingest_watermark` table, and ingests any file whose pair changed.
 * Watermarks advance ONLY after a successful ingest (advance-then-ingest
 * would silently drop turns on partial failure).
 *
 * Float-precision sharp edge: `statSync().mtimeMs` is a float; SQLite's
 * INTEGER affinity stores fractional values as REAL despite the declared
 * column type, so the `===` compare on read-back fails forever and the
 * scan re-ingests every file on every invocation. Normalize at the boundary
 * with `Math.floor(stat.mtimeMs)` — the same `Math.floor` pattern Day 2's
 * jsonl-reader.ts already uses for its etag cache.
 *
 * Honors `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GEMINI_HOME` env overrides so that users
 * who relocate their transcript roots still get scanned.
 *
 * @module recall/mtime-scan
 */

import { isUnderRemoteRoot } from './mirror-meta.js';
import { layouts, sessionIdFromPath, type TranscriptVendor, type TranscriptRoot } from './transcript-layout.js';
import { statSync } from 'node:fs';
import { getDb } from '../db.js';
import { dbPath } from '../paths.js';
import { transcriptFiles } from './transcript-files.js';
import { pendingResets } from './mirror-reset.js';
import { transcriptRoots } from './transcript-roots.js';
import { log } from '../log.js';
import { ingestSessionMessages, queryLocalEvidence } from './message-ingest.js';

interface WatermarkRow {
  transcript_path: string;
  last_mtime: number;
  last_size: number;
  evidence_version: string | null;
  vendor: TranscriptVendor;
}

export interface ScanResult {
  scanned: number;
  unchanged: number;
  ingested: number;
  /** Files a `guard` vetoed (the hub's cross-host collision refusal). A
   *  refusal is PERMANENT until the operator acts, so it is counted apart
   *  from `failed`, which means "retry me on the next sweep". */
  refused: number;
  failed: number;
  /** Messages added or corrected. */
  rows: number;
}

/** A home or mirror vendor directory and its layout. */
export type ScanRoot = TranscriptRoot;

export interface MtimeScanOptions {
  vendors?: TranscriptVendor[];
  /** When given, REPLACES the home roots (and `vendors` is ignored). Each
   *  entry is walked exactly as the home roots are, so the watermark key (the
   *  walked path) is byte-identical to `mirrorFilePath(...)`. */
  roots?: ScanRoot[];
  /** Pre-ingest veto (the hub's cross-host collision check, spec S11). A
   *  returned string is the refusal reason: the file counts as `failed`, is
   *  not ingested, and its watermark is left untouched. */
  guard?: (file: string, vendor: TranscriptVendor) => string | null;
  /** Full repair: read every file, also an unchanged one (IngestOptions.correct). */
  correct?: boolean;
}

export async function mtimeScan(opts?: MtimeScanOptions): Promise<ScanResult> {
  const roots = opts?.roots ?? transcriptRoots().filter(r => !opts?.vendors || opts.vendors.includes(r.vendor));

  const db = getDb(dbPath());
  const watermarks = new Map<string, WatermarkRow>();
  const rows = db.all('SELECT * FROM ingest_watermark') as unknown as WatermarkRow[];
  for (const row of rows) {
    watermarks.set(row.transcript_path, row);
  }

  const resets = pendingResets(db);

  const result: ScanResult = { scanned: 0, unchanged: 0, ingested: 0, refused: 0, failed: 0, rows: 0 };

  for (const root of roots) {
    const { vendor } = root;
    for (const file of transcriptFiles(root)) {
      result.scanned++;
      let stat;
      try { stat = statSync(file); } catch { continue; }
      const known = watermarks.get(file);
      const mtimeInt = Math.floor(stat.mtimeMs);
      const source = layouts[vendor].evidence;
      const local = source && !isUnderRemoteRoot(file) ? source : undefined;
      // Empty string marks a resolved row. NULL on an older watermark means
      // evidence was never checked, so retry once even for a finished file.
      const unchanged = known && known.last_mtime === mtimeInt && known.last_size === stat.size;
      let version: string | undefined;
      if (local && !(unchanged && known.evidence_version === '')) {
        try { version = local.version(file); } catch { /* unreadable: retry next scan */ }
      }
      if (unchanged && !opts?.correct && !resets.has(file) && (!local || known.evidence_version === '' || known.evidence_version === version)) {
        result.unchanged++;
        continue;
      }
      const sessionId = sessionIdFromPath(file, vendor);
      if (opts?.guard) {
        let refusal: string | null;
        try { refusal = opts.guard(file, vendor); } catch (e) {
          result.failed++;
          log({ level: 'warn', source: 'recall:mtime-scan', summary: `Cannot judge, retried by the next scan: ${file}: ${(e as Error).message}` });
          continue;
        }
        if (refusal !== null) {
          result.refused++;
          // DEBUG, not warn: a refusal is permanent, so every sweep would
          // re-log it forever. The durable record is the guard's own
          // once-per-path `session-id collision … source=scan` hub.log line.
          log({
            level: 'debug',
            source: 'recall:mtime-scan',
            summary: `Ingest refused, watermark not advanced: ${file}`,
            data: { path: file, vendor, reason: refusal },
          });
          continue;
        }
      }
      try {
        // ingestSessionMessages signals load/parse and DB-insert failures via a
        // returned `error` field (soft errors), not by throwing. Treat those as
        // failures too — otherwise the watermark would advance past a file that
        // never actually ingested, marking a corrupt transcript permanently
        // clean (it would only be retried if its mtime/size later changed).
        const evidence = local?.read(file, sessionId, queryLocalEvidence);
        const ingestResult = await ingestSessionMessages(sessionId, file, vendor, {
          ...(evidence ? { evidence } : {}),
          ...(opts?.correct ? { correct: true } : {}),
        });
        result.rows += ingestResult.chunksCreated;
        if (ingestResult.error) {
          result.failed++;
          log({
            level: 'warn',
            source: 'recall:mtime-scan',
            summary: `Ingest failed, watermark not advanced: ${file}`,
            data: { path: file, vendor, error: ingestResult.error },
          });
          continue;
        }
        if (local && (version === undefined || evidence?.status === 'failed')) {
          result.ingested++;
          continue;
        }
        const waitForEvidence = evidence?.status === 'missing'
          || (ingestResult.retrievalClass === 'agent' && !evidence?.parent);
        const evidenceVersion = local ? (waitForEvidence ? version : '') : null;
        // Watermark advances ONLY after a successful ingest. On failure, the
        // next scan retries — advance-then-ingest would silently drop missed
        // turns on partial failure.
        db.run(
          `INSERT INTO ingest_watermark (transcript_path, last_mtime, last_size, vendor, evidence_version)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(transcript_path) DO UPDATE SET last_mtime=excluded.last_mtime, last_size=excluded.last_size,
             evidence_version=excluded.evidence_version`,
          [file, mtimeInt, stat.size, vendor, evidenceVersion],
        );
        result.ingested++;
      } catch {
        result.failed++;
      }
    }
  }
  return result;
}

export { sessionIdFromPath } from './transcript-layout.js';
