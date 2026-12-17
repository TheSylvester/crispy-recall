/**
 * `recall hub …` subcommands (spec §2.1): serve, token, status,
 * install-service. Entered from recall.ts BEFORE `maybeRunT1()`.
 *
 * @module hub/cli
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { globSync } from 'glob';
import { getDb } from '../db.js';
import { readHubConfig, readSatelliteConfig, writeHubConfig } from '../installer/config.js';
import { dbPath, logsDir, remoteRoot, runDir } from '../paths.js';
import { getBinaryPath, getModelPath } from '../recall/embedder.js';
import { sessionIdFromPath, vendorPattern, isTranscriptVendor, type TranscriptVendor } from '../recall/transcript-layout.js';
import { classifySession } from '../recall/session-classifier.js';
import { defaultClaudeRoot, defaultCodexRoot, defaultGeminiRoot } from '../recall/transcript-roots.js';
import { mirrorHostSummary, mirrorHosts, mirrorRoots } from './mirror.js';
import { WIRE_VERSION } from './protocol.js';
import {
  STALE_RECORD_MS, clearHostRefusals, hubDaemonAlive, hubLogPath, readHostRecords, readPackageVersion,
  type HubRecord,
} from './runtime.js';
import { checkBindPolicy, startHubServer } from './server.js';
import { runInstallService } from './service.js';
import { issueHubToken, listHubTokenHosts, revokeHubToken } from './tokens.js';

export const DEFAULT_HUB_BIND = '127.0.0.1';
export const DEFAULT_HUB_PORT = 7877;

export interface HubCliFlags {
  bind?: string;
  port?: string;
  detach: boolean;
  publicOk: boolean;
  host?: string;
  revoke?: string;
  json: boolean;
  yes: boolean;
}

export function hubUsage(): string {
  return [
    'Usage:',
    '  recall hub serve [--bind <addr>] [--port <n>] [--detach] [--i-know-this-is-public]',
    '  recall hub token --host <name> | --revoke <name>',
    '  recall hub status [--json]',
    '  recall hub install-service',
    '  recall hub release-foreign-scans [--yes]',
  ].join('\n');
}

export async function runHubCommand(sub: string | undefined, f: HubCliFlags): Promise<number> {
  switch (sub) {
    case 'serve': return runServe(f);
    case 'token': return runToken(f);
    case 'status': return runStatus(f.json);
    case 'release-foreign-scans': return runReleaseForeignScans({ apply: f.yes });
    case 'install-service': {
      const r = runInstallService();
      for (const m of r.messages) console.log(m);
      return r.code;
    }
    default:
      console.error(sub ? `recall hub: unknown subcommand "${sub}"` : 'recall hub: a subcommand is required');
      console.error(hubUsage());
      return 1;
  }
}

// ---------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------

async function runServe(f: HubCliFlags): Promise<number> {
  const config = readHubConfig();

  let port: number;
  if (f.port !== undefined) {
    if (!/^\d+$/.test(f.port) || Number(f.port) > 65535) {
      console.error(`recall hub: --port must be an integer 0-65535 (got "${f.port}")`);
      return 1;
    }
    port = Number(f.port);
  } else {
    port = config?.port ?? DEFAULT_HUB_PORT;
  }
  // An ABSENT `bind` key in an existing config is ANY (§2.2); no config at all
  // means the loopback default.
  const bind: string | undefined = f.bind !== undefined ? f.bind : (config ? config.bind : DEFAULT_HUB_BIND);

  // Persist BEFORE binding when given; a resolved `--port 0` is never persisted.
  if (f.bind !== undefined || (f.port !== undefined && port > 0)) {
    writeHubConfig({
      bind: bind ?? '',
      port: port > 0 ? port : (config?.port ?? DEFAULT_HUB_PORT),
      installedAt: config?.installedAt ?? new Date().toISOString(),
    });
  }

  // Preflight: the daemon serves nothing without the runtime and the DB.
  const missing: string[] = [];
  if (!existsSync(getBinaryPath())) missing.push(`embedding binary (${getBinaryPath()})`);
  if (!existsSync(getModelPath())) missing.push(`model (${getModelPath()})`);
  if (!existsSync(dbPath())) missing.push(`database (${dbPath()})`);
  if (missing.length) {
    console.error(`recall hub: not installed on this machine — missing ${missing.join(', ')}. Run \`recall install\`, then \`recall doctor\`.`);
    return 1;
  }

  const policy = checkBindPolicy(bind, { publicOk: f.publicOk, tokenCount: listHubTokenHosts().length });
  if (!policy.ok) {
    console.error(policy.message);
    return 1;
  }

  if (f.detach) {
    mkdirSync(runDir(), { recursive: true });
    mkdirSync(logsDir(), { recursive: true });
    const logFd = openSync(hubLogPath(), 'a');
    const args = [process.argv[1]!, 'hub', 'serve', '--bind', policy.bind, '--port', String(port)];
    if (f.publicOk) args.push('--i-know-this-is-public');
    const child = spawn(process.execPath, args, {
      detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true, env: { ...process.env },
    });
    child.unref();
    console.log(`recall hub: started in the background (pid ${child.pid ?? '?'}) — log: ${hubLogPath()}`);
    return 0;
  }

  // Open the database ONCE before listen: U0's codex re-key gate throws on
  // every normal open until the marker is written, and without this the
  // daemon would start and every push and query would 500.
  try {
    getDb(dbPath());
  } catch (e) {
    if ((e as Error).name === 'MigrationPendingError') {
      console.error('recall hub: database migration pending — run `recall install` (or `recall repair --rekey-codex`) on the hub before starting the daemon');
      return 1;
    }
    throw e;
  }

  let handle;
  try {
    handle = await startHubServer({
      bind: policy.bind, port, installSignalHandlers: true, exitOnShutdown: true,
    });
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  console.log(`recall hub: listening on ${handle.address}:${handle.port} (pid ${process.pid}, wire ${WIRE_VERSION})`);
  if (policy.cls === 'any') console.error('recall hub: WARNING — bound to every interface; only a valid token can reach the index.');
  // Foreground for systemd: never resolves; the signal handlers exit the process.
  return new Promise<number>(() => { /* runs until a signal */ });
}

// ---------------------------------------------------------------------------
// token
// ---------------------------------------------------------------------------

function runToken(f: HubCliFlags): number {
  if (f.revoke !== undefined) {
    const removed = revokeHubToken(f.revoke);
    console.log(removed
      ? `recall hub: token for "${f.revoke}" revoked — effective immediately, no restart needed`
      : `recall hub: no token for "${f.revoke}"`);
    return 0;
  }
  if (f.host === undefined) {
    console.error('recall hub token: --host <name> or --revoke <name> is required');
    return 1;
  }
  let token: string;
  try {
    token = issueHubToken(f.host);
  } catch (e) {
    console.error(`recall hub token: ${(e as Error).message}`);
    return 1;
  }
  const config = readHubConfig();
  const hubUrl = `http://${config?.bind || DEFAULT_HUB_BIND}:${config?.port ?? DEFAULT_HUB_PORT}`;
  console.log(`recall hub: token for "${f.host}" (shown once, never stored in the clear):`);
  console.log(token);
  console.log(`On the satellite: recall install --hub ${hubUrl} --token - (paste the token on stdin)`);
  console.log('The token is effective immediately, no restart needed.');
  return 0;
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

export interface HubStatusReport {
  configured: { bind: string | null; port: number } | null;
  daemon: {
    alive: boolean; pid: number | null; bind: string | null; address: string | null; port: number | null;
    startedAt: string | null; uptimeSec: number | null;
  };
  version: string;
  wire: number;
  tokens: string[];
  remoteRoot: string;
  hosts: Array<{
    host: string; files: number; bytes: number; sidecarless: number;
    lastPushAt: string | null; lastQueryAt: string | null; lastFullManifestAt: string | null; refusedCollisions: number;
  }>;
}

export function getHubStatus(): HubStatusReport {
  const config = readHubConfig();
  const { alive, record } = hubDaemonAlive();
  const records = readHostRecords();
  const hostNames = [...new Set([...mirrorHosts(), ...Object.keys(records)])].sort();
  return {
    configured: config ? { bind: config.bind ?? null, port: config.port } : null,
    daemon: {
      alive,
      pid: record?.pid ?? null,
      bind: record?.bind ?? null,
      address: record?.address ?? record?.bind ?? null,
      port: record?.port ?? null,
      startedAt: record?.startedAt ?? null,
      uptimeSec: alive && record ? Math.max(0, Math.round((Date.now() - Date.parse(record.startedAt)) / 1000)) : null,
    },
    version: readPackageVersion(),
    wire: WIRE_VERSION,
    tokens: listHubTokenHosts(),
    remoteRoot: remoteRoot(),
    hosts: hostNames.map((host) => {
      const s = mirrorHostSummary(host);
      const r = records[host];
      return {
        host, files: s.files, bytes: s.bytes, sidecarless: s.sidecarless,
        lastPushAt: r?.lastPushAt ?? null, lastQueryAt: r?.lastQueryAt ?? null,
        lastFullManifestAt: r?.lastFullManifestAt ?? null, refusedCollisions: r?.refusedCollisions ?? 0,
      };
    }),
  };
}

function runStatus(json: boolean): number {
  const s = getHubStatus();
  if (json) { console.log(JSON.stringify(s, null, 2)); return 0; }
  console.log('recall hub status');
  console.log('-----------------');
  console.log(`Configured:    ${s.configured ? `${s.configured.bind ?? '(absent bind = ANY)'}:${s.configured.port}` : 'none (defaults 127.0.0.1:7877)'}`);
  console.log(`Daemon:        ${s.daemon.alive ? `alive pid ${s.daemon.pid}, resolved ${s.daemon.address}:${s.daemon.port}, up ${s.daemon.uptimeSec}s` : 'not running'}`);
  console.log(`Version/wire:  ${s.version} / ${s.wire}`);
  console.log(`Tokens:        ${s.tokens.length ? s.tokens.join(', ') : 'none'}`);
  console.log(`Mirror root:   ${s.remoteRoot}`);
  if (s.hosts.length === 0) console.log('Hosts:         none');
  for (const h of s.hosts) {
    console.log(`Host ${h.host}:`);
    console.log(`  files ${h.files}, bytes ${h.bytes}, sidecar-less ${h.sidecarless}`);
    console.log(`  last push ${h.lastPushAt ?? 'never'}, last query ${h.lastQueryAt ?? 'never'}`);
    console.log(`  last full manifest ${h.lastFullManifestAt ?? 'never'}, refused collisions ${h.refusedCollisions}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// release-foreign-scans
// ---------------------------------------------------------------------------

/**
 * Hand sessions back to the satellite that owns them (the 2026-09-05 defect).
 *
 * A hub process that ran with `CODEX_HOME=/mnt/c/…` scanned a Windows tree and
 * claimed those sessions as LOCAL. The provenance row then names a path that
 * no sweep ever advances, and every push of the same id from the satellite is
 * refused as a collision. Dropping the provenance row and the local watermark
 * lets the mirror path re-adopt the session; the messages stay, because the
 * message ids are identical and `INSERT OR IGNORE` dedupes them.
 */
export interface ForeignScanRow {
  sessionId: string;
  vendor: TranscriptVendor;
  localPath: string;
  mirrorPath: string;
  host: string;
}

/** Forward-slashed, with one trailing separator — the containment idiom. */
function prefixOf(dir: string): string {
  const p = dir.replace(/\\/g, '/');
  return p.endsWith('/') ? p : `${p}/`;
}

/**
 * sessionId → the first mirror file that carries it, per vendor.
 *
 * Keyed by the CANONICAL id, because that is what `session_provenance` stores:
 * the sweep classifies before it ingests (sweep.ts:46-49), and a Codex
 * subagent's canonical id is its `session_meta.id`, not the rollout filename
 * UUID. The raw basename id is indexed too, as a fallback for a row written
 * before classification or by a different id shape.
 */
function mirrorIndex(): Map<string, { path: string; host: string }> {
  const out = new Map<string, { path: string; host: string }>();
  const remotePrefix = prefixOf(remoteRoot());
  const add = (key: string, value: { path: string; host: string }): void => {
    if (!out.has(key)) out.set(key, value);
  };
  for (const { root, vendor } of mirrorRoots()) {
    const host = root.replace(/\\/g, '/').slice(remotePrefix.length).split('/')[0] ?? '';
    for (const file of globSync(vendorPattern({ root, vendor }), { nodir: true })) {
      const norm = file.replace(/\\/g, '/');
      const raw = sessionIdFromPath(norm, vendor);
      const value = { path: norm, host };
      let canonical = raw;
      try {
        canonical = classifySession({ sessionId: raw, transcriptPath: norm, vendor }).canonicalSessionId;
      } catch { /* an unreadable mirror file still answers to its basename id */ }
      add(`${vendor}:${canonical}`, value);
      add(`${vendor}:${raw}`, value);
    }
  }
  return out;
}

/** Provenance rows that came from an env-override root AND exist in a mirror. */
export function findForeignScans(): ForeignScanRow[] {
  const db = getDb(dbPath());
  const rows = db.all(
    `SELECT session_id AS sid, vendor, transcript_path AS path
       FROM session_provenance
      WHERE transcript_path IS NOT NULL AND transcript_path <> ''`,
  ) as Array<{ sid: string; vendor: string; path: string }>;
  const known = [prefixOf(remoteRoot()), prefixOf(defaultClaudeRoot()), prefixOf(defaultCodexRoot()), prefixOf(defaultGeminiRoot())];
  const mirrors = mirrorIndex();
  const out: ForeignScanRow[] = [];
  for (const row of rows) {
    if (!isTranscriptVendor(row.vendor)) continue;
    const local = row.path.replace(/\\/g, '/');
    if (known.some((k) => local.startsWith(k))) continue;
    const hit = mirrors.get(`${row.vendor}:${row.sid}`);
    if (!hit) continue;
    out.push({ sessionId: row.sid, vendor: row.vendor, localPath: row.path, mirrorPath: hit.path, host: hit.host });
  }
  return out;
}

export interface ReleaseOptions {
  apply?: boolean;
  /** Test seam — never signal a real process from a unit test. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Test seam — the process table to read cmdlines from. */
  procRoot?: string;
}

/**
 * Is the recorded pid still THIS daemon? `hubDaemonAlive()` only asks whether
 * the pid exists, and a pid is recycled after a reboot — SIGUSR1 to a stranger
 * is not acceptable. Require a fresh heartbeat, and where `/proc` exists,
 * require the command line to name recall.js.
 */
export function daemonIsOurs(record: HubRecord, procRoot = '/proc'): boolean {
  if (typeof record.ts !== 'number' || Date.now() - record.ts >= STALE_RECORD_MS) return false;
  if (!existsSync(procRoot)) return true; // no process table to ask (BSD, Windows)
  try {
    return readFileSync(join(procRoot, String(record.pid), 'cmdline'), 'utf-8')
      .replace(/\0/g, ' ')
      .includes('recall.js');
  } catch {
    return false;
  }
}

export function runReleaseForeignScans(opts: ReleaseOptions = {}): number {
  // A satellite has no local index: `findForeignScans()` would open (and so
  // CREATE) a recall.db that must never exist there — the same guard the other
  // DB-touching subcommands carry (recall.ts:1474-1478).
  if (readSatelliteConfig()) {
    console.error('recall hub release-foreign-scans: not available in satellite mode (the hub owns the index)');
    return 1;
  }

  const rows = findForeignScans();
  for (const r of rows) {
    console.log(`release sid=${r.sessionId} local=${r.localPath} mirror=${r.mirrorPath} host=${r.host}`);
  }
  if (rows.length === 0) {
    console.log('recall hub: no foreign-scanned sessions — nothing to release.');
    return 0;
  }
  if (!opts.apply) {
    console.log(`${rows.length} session(s) would be released. Re-run with --yes to apply.`);
    return 0;
  }

  // BEGIN IMMEDIATE: take the write lock up front so a running daemon's sweep
  // never interleaves. The transaction stays short (two deletes per row).
  const db = getDb(dbPath());
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const r of rows) {
      db.run('DELETE FROM session_provenance WHERE session_id = ?', [r.sessionId]);
      db.run('DELETE FROM ingest_watermark WHERE transcript_path = ?', [r.localPath]);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    console.error(`recall hub: release failed, nothing changed: ${(e as Error).message}`);
    return 1;
  }
  console.log(`released ${rows.length} session(s); messages were left untouched.`);

  // The refusal counter is a STANDING warning on both doctors (§U1). The
  // collisions it counts are exactly the rows this command just released, so
  // clear it for every host that got rows back — otherwise the satellite is
  // told to run this command for ever. Only a host that HAS refusals on
  // record is touched: `updateHostRecord()` creates a record for an unknown
  // host, and a release must not invent one.
  const records = readHostRecords();
  for (const host of [...new Set(rows.map((r) => r.host))]) {
    const rec = records[host];
    if (!rec || (rec.refusedCollisions === 0 && rec.refusedRecent.length === 0)) continue;
    clearHostRefusals(host);
    console.log(`refusals cleared host=${host}`);
  }

  const { alive, record } = hubDaemonAlive();
  if (alive && record && daemonIsOurs(record, opts.procRoot)) {
    const kill = opts.kill ?? ((pid: number, signal: NodeJS.Signals) => { process.kill(pid, signal); });
    try {
      kill(record.pid, 'SIGUSR1');
      console.log(`sweep requested pid=${record.pid}`);
    } catch (e) {
      console.error(`recall hub: could not signal pid ${record.pid}: ${(e as Error).message}`);
    }
  } else {
    console.log('daemon not running: the next sweep adopts them');
  }
  return 0;
}
