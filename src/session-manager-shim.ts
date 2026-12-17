/**
 * Session Manager Shim — minimal surface lifted recall code expects
 *
 * Three call-site needs documented in plan §4:
 *   - findSession      (legacy lookup; recall callers now pass paths directly)
 *   - loadSession      (legacy whole-session load; vendor readers preferred)
 *   - listAllSessions  (catchup enumeration; Phase 5 fills this in)
 *
 * Day 4 implementation: listAllSessions now globs the on-disk transcript roots
 * (CLAUDE_CONFIG_DIR / CODEX_HOME overrides honored) and tags each descriptor
 * with its vendor so the lifted catchup orchestrator can drive the 4-arg
 * ingestSessionMessages signature.
 *
 * @module session-manager-shim
 */

import { globSync } from 'glob';
import { sessionIdFromPath, vendorPattern, type TranscriptVendor } from './recall/transcript-layout.js';
import { transcriptRoots } from './recall/transcript-roots.js';
import { mirrorRoots } from './hub/mirror.js';
import type { TranscriptEntry } from './transcript.js';

/** Subset of the session descriptor that the lifted recall code reads. */
export interface ShimSessionInfo {
  sessionId: string;
  path: string;             // JSONL file path
  isSidechain: boolean;     // always false in standalone — no system sessions
  vendor: TranscriptVendor;
  projectPath?: string | null;
}

/**
 * Resolve a session ID to its on-disk descriptor.
 *
 * Phase 3 will glob ~/.claude/projects/**\/*.jsonl and ~/.codex/sessions/...
 * Day 1 returns undefined.
 */
export function findSession(_sessionId: string): ShimSessionInfo | undefined {
  return undefined;
}

/**
 * Load a session's transcript entries.
 *
 * Phase 3 will dispatch on /.claude/ vs /.codex/ path prefix.
 * Day 1 returns an empty array — the CLI's Day 1 surface (search / list)
 * does not invoke this path.
 */
export async function loadSession(_sessionId: string): Promise<TranscriptEntry[]> {
  return [];
}

/** Local sessions precede mirrors for the hub's cross-host collision guard. */
export function listAllSessions(opts?: { vendors?: TranscriptVendor[] }): ShimSessionInfo[] {
  const out: ShimSessionInfo[] = [];
  for (const root of [...transcriptRoots(), ...mirrorRoots()]) {
    const { vendor } = root;
    if (opts?.vendors && !opts.vendors.includes(vendor)) continue;
    for (const path of globSync(vendorPattern(root), { nodir: true })) {
      out.push({ sessionId: sessionIdFromPath(path, vendor), path, isSidechain: false, vendor });
    }
  }
  return out;
}
