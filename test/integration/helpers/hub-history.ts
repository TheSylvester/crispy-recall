/**
 * Random hub histories — the same pushes, resets, repairs and accidents, once
 * with whole reads and once with resume points, and a picture of the index
 * after every step. Used by hub-tail-ingest.test.ts.
 *
 * Runs on the hub's own functions (mirror append, push ingest, sweep) without
 * HTTP. The caller owns the sandbox root and the clock.
 */
import { createHash } from 'node:crypto';
import { rmSync, truncateSync, utimesSync } from 'node:fs';
import { basename } from 'node:path';
import { getDb } from '../../../src/db.js';
import { dbPath } from '../../../src/paths.js';
import { mergeMirrorMeta, readMirrorMeta } from '../../../src/recall/mirror-meta.js';
import { fileStamp } from '../../../src/recall/file-memory.js';
import { fileIdentity, markReset, pendingResets } from '../../../src/recall/mirror-reset.js';
import { ingestSessionMessages, type IngestOptions } from '../../../src/recall/message-ingest.js';
import { runPurgeMeta } from '../../../src/recall/purge-meta.js';
import type { ResumePoints } from '../../../src/recall/resume-point.js';
import { runPushIngest, type PushIngestDeps, type PushIngestJob } from '../../../src/hub/ingest-queue.js';
import { appendMirrorBytes, appendTarget, mirrorFilePath, writeSidecar } from '../../../src/hub/mirror.js';
import { metaToSidecar, type AppendMeta } from '../../../src/hub/protocol.js';
import { runMirrorSweep } from '../../../src/hub/sweep.js';

const HOST = 'sat';
const PARENT = '0190bbbb-0000-7000-8000-000000000000';

/** One transcript on the satellite. */
interface Source {
  vendor: 'claude' | 'codex';
  sessionId: string;
  rel: string;
  mirror: string;
  agent: boolean;
  /** Its entries carry no cwd at first. */
  lateCwd: boolean;
  /** Its ids occur again, and its tool outputs come late. A point is seldom possible then. */
  wild: boolean;
  bytes: Buffer;
  pushed: number;
  rewritten: boolean;
  /** Codex calls without an output, and those that have one. */
  open: string[];
  closed: string[];
  /** Claude entries, for repeats and forks. */
  written: Array<Record<string, unknown>>;
}

export interface History {
  /** One line per step: what happened, and digests of the tables. */
  steps: string[];
  /** Reads by mode, and by the reason of a whole read. */
  reads: Record<string, number>;
  messages: number;
}

export interface HistoryOptions {
  seed: number;
  steps: number;
  /** A fresh store for a hub start. Undefined: every read is a whole one. */
  newPoints?: () => ResumePoints;
  clock: { now: number };
}

/** mulberry32 */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export async function runHistory({ seed, steps, newPoints, clock }: HistoryOptions): Promise<History> {
  const rnd = random(seed);
  const int = (n: number): number => Math.floor(rnd() * n);
  const pick = <T>(list: T[]): T => list[int(list.length)]!;
  const db = getDb(dbPath());
  db.exec('PRAGMA synchronous = OFF');

  let points = newPoints?.();
  const reads: Record<string, number> = {};
  const count = (key: string): void => { reads[key] = (reads[key] ?? 0) + 1; };
  const deps = (): PushIngestDeps => ({
    spawnEmbed() {}, onRefused() {},
    log(line) {
      count(line.split(' ')[0]!);
      const read = / mode=(\w+) read=\d+(?: reason=([\w-]+))?$/.exec(line);
      if (read) { count(read[1]!); if (read[2]) count(`full:${read[2]}`); }
    },
    ...(points ? { resumePoints: points } : {}),
  });

  const sources: Source[] = [];
  const jobs: PushIngestJob[] = [];
  let serial = 0;
  const time = (): string => new Date(1.7e12 + serial++ * 1000).toISOString();
  const text = (): string => `${pick(['hello é€ 😀 ', 'ok ', 'a\0b '])}${serial++}${rnd() < 0.5 ? ` ${'x'.repeat(60)}` : ''}`;
  const write = (s: Source, line: string): void => { s.bytes = Buffer.concat([s.bytes, Buffer.from(`${line}\n`)]); };

  function newSource(): Source {
    const n = sources.length;
    const id = `0190aaaa-0000-7000-8000-${(n + 1).toString(16).padStart(12, '0')}`;
    const vendor = rnd() < 0.5 ? 'claude' : 'codex';
    const agent = vendor === 'claude' && rnd() < 0.1;
    // A second file of a session that has one.
    const twins = sources.filter(s => s.vendor === 'claude' && !s.agent);
    const sessionId = vendor === 'claude' && !agent && twins.length > 0 && rnd() < 0.08 ? pick(twins).sessionId : id;
    const rel = vendor === 'codex' ? `sessions/2026/12/25/rollout-2026-12-25T00-00-00-${id}.jsonl`
      : agent ? `projects/p${n}/${id}/subagents/agent-${n}.jsonl` : `projects/p${n}/${sessionId}.jsonl`;
    const source: Source = {
      vendor, sessionId, rel, agent, mirror: mirrorFilePath(HOST, vendor, rel), lateCwd: rnd() < 0.15, wild: rnd() < 0.35,
      bytes: Buffer.alloc(0), pushed: 0, rewritten: false, open: [], closed: [], written: [],
    };
    if (vendor === 'codex') {
      write(source, JSON.stringify({ timestamp: time(), type: 'session_meta', payload: {
        id, ...(rnd() < 0.9 ? { cwd: `/w/${n}` } : {}),
        ...(rnd() < 0.1 ? { source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } } } : {}),
      } }));
    }
    sources.push(source);
    return source;
  }

  function claudeLine(s: Source): void {
    const cwd = s.lateCwd && s.bytes.length < 4000 ? {} : { cwd: `/w/${s.rel.length}` };
    const base = { uuid: `u${serial++}`, ...(rnd() < 0.05 ? {} : { timestamp: time() }), ...cwd };
    const said = (role: string, content: unknown, more = {}) => ({ type: role, ...base, ...more, message: { role, content } });
    const tool = { type: 'tool_use', id: 't', name: 'Bash', input: {} };
    const r = rnd();
    let entry: Record<string, unknown>;
    if (r < 0.3) entry = said('user', text());
    else if (r < 0.5) entry = said('assistant', [{ type: 'thinking', thinking: 't' }, { type: 'text', text: text() }, tool]);
    else if (r < 0.62) entry = said('assistant', [tool]);
    else if (r < 0.72) entry = said('user', [{ type: 'tool_result', tool_use_id: 't', content: 'r' }]);
    else if (r < 0.8) entry = said('user', `${pick(['<task-notification> ', 'Base directory '])}${text()}`, { isMeta: true });
    else if (r < 0.84) entry = { type: 'progress', ...base, parentToolUseID: 'p', data: { message: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'sub' }] } } } };
    else if (r < 0.88) entry = { type: 'system', ...base, content: `sys ${serial}` };
    else if (r < 0.9) entry = { type: 'queue-operation' };
    else if (r < 0.93) entry = { type: 'user', timestamp: time(), message: { role: 'user', content: 'no uuid' } };
    else if (s.wild && r < 0.94 && s.written.length > 0) entry = pick(s.written); // the same uuid again
    else if (s.wild && r < 0.955) {
      const parent = sources.find(o => o !== s && o.written.length > 0);
      for (const e of parent?.written.slice(0, 1 + int(4)) ?? []) { write(s, JSON.stringify(e)); s.written.push(e); }
      return;
    } else entry = { type: 'summary', summary: 's', leafUuid: 'q' };
    if (entry['uuid']) s.written.push(entry);
    write(s, JSON.stringify(entry));
  }

  function codexLine(s: Source): void {
    const line = (type: string, payload: unknown): void => write(s, JSON.stringify({ timestamp: rnd() < 0.03 ? undefined : time(), type, payload }));
    const item = (payload: unknown): void => line('response_item', payload);
    const message = (role: string, content: string): void => item({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }] });
    const call = (id: string): void => item(rnd() < 0.6
      ? { type: 'function_call', call_id: id, name: 'exec_command', arguments: '{"cmd":"ls"}' }
      : { type: 'custom_tool_call', call_id: id, name: 'apply_patch', input: '*** Begin Patch\n*** Add File: a\n+x\n*** Update File: b\n-a\n+b\n*** End Patch' });
    const output = (id: string): void => item({ type: rnd() < 0.5 ? 'function_call_output' : 'custom_tool_call_output', call_id: id, output: 'Exit code: 0\nOutput:\nhi' });
    const close = (): void => { const [id] = s.open.splice(int(s.open.length), 1); s.closed.push(id!); output(id!); };
    if (!s.wild && s.open.length > 0 && rnd() < 0.95) return close();
    const r = rnd();
    if (r < 0.14) line('turn_context', { ...(rnd() < 0.7 ? { cwd: '/w/x' } : {}), model: 'm' });
    else if (r < 0.2) line('event_msg', { type: 'token_count' });
    else if (r < 0.23) line('compacted', { message: 'c', replacement_history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old' }] }] });
    else if (r < 0.33) message('user', `${rnd() < 0.2 ? '<environment_context> ' : ''}${text()}`);
    else if (r < 0.48) message('assistant', text());
    else if (r < 0.52) message('developer', 'd');
    else if (r < 0.58) item({ type: 'reasoning', summary: rnd() < 0.5 ? [{ type: 'summary_text', text: 'why' }] : [] });
    else if (r < 0.62) item({ type: 'web_search_call', status: pick(['completed', 'open']), action: { query: 'q' } });
    else if (r < 0.78) { const id = `c${serial++}`; s.open.push(id); call(id); }
    else if (r < 0.955 && s.open.length > 0) close();
    else if (r < 0.965) { const id = `orphan${serial++}`; s.closed.push(id); output(id); }
    else if (s.wild && r < 0.975 && s.closed.length > 0) call(pick(s.closed)); // the id again, or a call after its output
    else if (s.wild && r < 0.985 && s.closed.length > 0) output(pick(s.closed));
    else if (r >= 0.985 && s.closed.length > 0) { const id = pick(s.closed); call(id); output(id); }
  }

  function writeTurn(s: Source): void {
    for (let n = 1 + int(6); n > 0; n--) {
      const r = rnd();
      if (r < 0.03) write(s, '{"broken": ');
      else if (r < 0.05) write(s, '');
      else if (r < 0.06) write(s, '\0\0\0');
      else if (s.vendor === 'claude') claudeLine(s);
      else codexLine(s);
    }
  }

  /** What a satellite and `handleAppend` do, in one or two requests. */
  function push(s: Source): void {
    if (s.pushed >= s.bytes.length) return;
    const start = s.pushed;
    const chance = rnd();
    const end = chance < 0.15 ? start + 1 + int(s.bytes.length - start)
      : chance < 0.3 ? Math.max(start + 1, s.bytes.length - 1) // a whole line, but its newline
      : s.bytes.length;
    const cuts = rnd() < 0.2 && end - start > 4 ? [start + 1 + int(end - start - 1), end] : [end];
    let offset = start;
    for (const cut of cuts) {
      if (cut <= offset) continue;
      const body = s.bytes.subarray(offset, cut);
      const final = cut === end;
      const cwd = rnd() < 0.3 ? { cwd: '/w/meta', ...(rnd() < 0.6 ? { key: `git:k${s.rel.length}` } : {}) } : {};
      const meta: AppendMeta = {
        ...cwd, ...(final ? { final: true } : {}),
        ...(s.agent ? { hook: { isSubagent: true, payloadSessionId: PARENT, agentId: 'a' } } : {}),
      };
      clock.now += 1000;
      const r = appendMirrorBytes(s.mirror, body, {
        offset, reset: s.rewritten && offset === 0, final, now: new Date(clock.now),
        beforeSwap: file => markReset(db, s.mirror, file),
      });
      if (!r.ok) throw new Error(`append: ${JSON.stringify(r)}`);
      // The time of the history, as if the append had left it.
      utimesSync(appendTarget(s.mirror), clock.now / 1000, clock.now / 1000);
      const after = r.written && fileStamp(r.written.file);
      if (after) points?.appended({ ...r.written!, after });
      writeSidecar(s.mirror, mergeMirrorMeta(readMirrorMeta(s.mirror), metaToSidecar(HOST, meta, new Date(clock.now).toISOString())));
      if (!r.incoming && (final || body.at(-1) === 0x0a)) {
        jobs.push({ host: HOST, vendor: s.vendor, rel: s.rel, abs: s.mirror, mtimeInt: clock.now, size: r.size, meta });
      }
      offset = cut;
    }
    s.rewritten = false;
    s.pushed = end;
    // The line that was sent without its newline goes on, and is no JSON any more.
    if (chance >= 0.15 && end === s.bytes.length - 1 && rnd() < 0.4) s.bytes = Buffer.concat([s.bytes.subarray(0, end), Buffer.from('!\n')]);
  }

  /** Somebody cuts the mirror, and other lines come after what is left. */
  function cut(s: Source): void {
    if (s.pushed === 0 || pendingResets(db).has(s.mirror)) return;
    const lineEnds = [...s.bytes.subarray(0, s.pushed).entries()].filter(([, byte]) => byte === 0x0a).map(([i]) => i + 1);
    if (lineEnds.length < 2) return;
    s.pushed = lineEnds[Math.max(0, lineEnds.length - 1 - int(4))]!;
    s.bytes = s.bytes.subarray(0, s.pushed);
    truncateSync(s.mirror, s.pushed);
    writeTurn(s);
    writeTurn(s);
    push(s);
  }

  /**
   * Lines are lost, and the file is sent from its start: as a reset, or after
   * the mirror was deleted. Not deleted while a reset is pending: its mark names
   * an inode, and whether the new file gets the same one is chance.
   */
  function rewrite(s: Source): void {
    const lines = s.bytes.toString().split('\n').filter(Boolean);
    lines.splice(int(lines.length), 1 + int(2));
    s.bytes = Buffer.from(lines.map(l => `${l}\n`).join(''));
    s.pushed = 0;
    if (rnd() < 0.5 || pendingResets(db).has(s.mirror)) s.rewritten = true;
    else rmSync(s.mirror, { force: true });
    push(s);
  }

  /** Another process reads the mirror: the CLI, a repair, a hook. */
  async function ingestElsewhere(s: Source, options?: IngestOptions): Promise<void> {
    if (s.pushed > 0) await ingestSessionMessages(s.agent ? basename(s.rel, '.jsonl') : s.sessionId, s.mirror, s.vendor, options);
  }

  function deleteRows(s: Source): void {
    const rows = db.all('SELECT message_id FROM messages WHERE session_id = ? ORDER BY message_seq', [s.sessionId]) as Array<{ message_id: string }>;
    if (rows.length === 0) return;
    if (rnd() < 0.3) db.run('DELETE FROM messages WHERE session_id = ?', [s.sessionId]);
    else db.run('DELETE FROM messages WHERE message_id = ?', [pick(rows).message_id]);
    // A row that no file has any more can keep the count right.
    if (rnd() < 0.3) db.run("INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at, message_role) VALUES (?, ?, ?, 'stale', 1, 'user')", [`stale${serial++}`, s.sessionId, int(rows.length)]);
  }

  function embedAll(): void {
    db.run(`INSERT OR IGNORE INTO message_vectors (message_id, embedding_q8, norm, quant_scale, embed_version)
            SELECT message_id, x'00', 1, 1, 3 FROM messages WHERE retrieval_class = 'hot'`);
    db.run('DELETE FROM embed_queue');
  }

  async function step(s: Source): Promise<string> {
    const r = rnd();
    if (r < 0.6) { writeTurn(s); if (rnd() < 0.8) push(s); return 'push'; }
    if (r < 0.615 && s.pushed > 0) { rewrite(s); return 'rewrite'; }
    if (r < 0.625) { cut(s); return 'cut'; }
    if (r < 0.66) { await ingestElsewhere(s); return 'other process'; }
    if (r < 0.675) { await runPurgeMeta(); return 'purge meta'; }
    if (r < 0.69) { deleteRows(s); return 'delete rows'; }
    if (r < 0.7) { if (s.vendor === 'codex') await ingestElsewhere(s, { hook: { isSubagent: true, payloadSessionId: PARENT, agentId: 'z' } }); return 'agent flip'; }
    if (r < 0.71) { db.run('UPDATE messages SET message_seq = message_seq + 1 WHERE session_id = ?', [s.sessionId]); return 'old order'; }
    if (r < 0.73) { await runMirrorSweep(); return 'sweep'; }
    if (r < 0.735) { points = newPoints?.(); return 'restart'; }
    if (r < 0.74) { clock.now += 25 * 60 * 60 * 1000; return 'a day'; }
    if (r < 0.82) { embedAll(); return 'embed'; }
    return 'nothing';
  }

  const hash = (rows: unknown): string => createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 12);
  const digest = (sql: string): string => hash(db.all(sql));
  /** Each mark, and whether it names the file that is there. The inode itself is chance. */
  const resets = () => db.all("SELECT substr(key, 14) AS path, value FROM schema_meta WHERE key LIKE 'mirror_reset:%' ORDER BY key")
    .map(({ path, value }) => [path, value === fileIdentity(path as string)]);
  const picture = (): string => [
    `messages=${digest('SELECT rowid, * FROM messages ORDER BY rowid')}`,
    `provenance=${digest('SELECT * FROM session_provenance ORDER BY session_id')}`,
    `aliases=${digest('SELECT * FROM session_aliases ORDER BY alias_id')}`,
    `watermarks=${digest('SELECT * FROM ingest_watermark ORDER BY transcript_path')}`,
    `resets=${hash(resets())}`,
    `vectors=${digest('SELECT message_id FROM message_vectors ORDER BY message_id')}`,
    `queue=${digest('SELECT * FROM embed_queue ORDER BY message_id')}`,
    `search=${digest("SELECT rowid, rank FROM messages_fts WHERE messages_fts MATCH 'hello OR ok' ORDER BY rank, rowid")}`,
  ].join(' ');

  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    clock.now += 1000;
    const source = sources.length < 4 || rnd() < 0.02 ? newSource() : pick(sources);
    const what = await step(source);
    // Now and then the queue is behind, and one read covers several pushes.
    if (rnd() < 0.85) for (let job; (job = jobs.shift());) await runPushIngest(job, deps());
    out.push(`${i} ${what} ${source.rel}: ${picture()}`);
  }
  return { steps: out, reads, messages: (db.get('SELECT COUNT(*) AS n FROM messages') as { n: number }).n };
}
