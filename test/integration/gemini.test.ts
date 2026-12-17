import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { closeDb, getDb } from '../../src/db.js';
import { dbPath } from '../../src/paths.js';
import { listAllSessions } from '../../src/session-manager-shim.js';
import { listSessions } from '../../src/recall/memory-queries.js';
import { mtimeScan, sessionIdFromPath } from '../../src/recall/mtime-scan.js';
import { ingestSessionMessages } from '../../src/recall/message-ingest.js';
import { repairMessages } from '../../src/recall/repair-messages.js';
import { geminiRoot } from '../../src/recall/transcript-roots.js';

let dir: string, file: string;
const scan = () => mtimeScan({ vendors: ['gemini'] });
const user = (content: string) => JSON.stringify({
  source: 'USER_EXPLICIT', type: 'USER_INPUT', step_index: 2,
  content: `<USER_REQUEST>\n${content}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>junk</ADDITIONAL_METADATA>`,
});
const db = () => getDb(dbPath());

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gemini-'));
  vi.stubEnv('RECALL_HOME', join(dir, 'recall'));
  vi.stubEnv('RECALL_REMOTE_ROOT', join(dir, 'remote'));
  vi.stubEnv('GEMINI_HOME', join(dir, 'gemini'));
  file = join(geminiRoot(), 'brain', 'demo', '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, user('hello'));
});
afterEach(() => {
  closeDb();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it('orders steps, preserves quoted tags and omits metadata, tools, thoughts and system text', async () => {
  const reply = { source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'héllo', thinking: 'junk', tool_calls: ['junk'], step_index: 6 };
  const prefix = JSON.stringify(reply) + '\n';
  const prompt = 'quote <USER_REQUEST> and </USER_REQUEST> <USER_SETTINGS_CHANGE>';
  writeFileSync(file, prefix + [user(prompt), '{', ...[
    { ...reply, type: 'RUN_COMMAND' }, { ...reply, source: 'SYSTEM' }, { ...reply, content: ' ' },
    { source: 'USER_EXPLICIT', type: 'USER_INPUT', step_index: 3, content: '<USER_SETTINGS_CHANGE>junk</USER_SETTINGS_CHANGE>' },
  ].map(r => JSON.stringify(r))].join('\n'));
  expect(await scan()).toMatchObject({ ingested: 1, failed: 0 });
  expect(db().all('SELECT message_text FROM messages ORDER BY message_seq').map(r => r.message_text)).toEqual([prompt, 'héllo']);
});

it('uses only the full log and one canonical watermark through a symlink', async () => {
  writeFileSync(join(dirname(file), 'transcript.jsonl'), user('truncated'));
  mkdirSync(join(dirname(file), 'chunks'));
  writeFileSync(join(dirname(file), 'chunks', 'transcript_full.jsonl'), user('duplicate'));
  expect(listAllSessions({ vendors: ["gemini"] })).toMatchObject([{ sessionId: 'demo' }]);
  expect(sessionIdFromPath(file.replaceAll('/', '\\'), 'gemini')).toBe('demo');
  expect(await scan()).toMatchObject({ scanned: 1, ingested: 1 });
  symlinkSync(join(dir, 'gemini'), join(dir, 'link'), 'junction');
  vi.stubEnv('GEMINI_HOME', join(dir, 'link'));
  expect(await scan()).toMatchObject({ scanned: 1, unchanged: 1, ingested: 0 });
});

it('keeps a rewind at the same step and identical turns in distinct sessions', async () => {
  await scan();
  expect(await repairMessages()).toEqual({ sessions: 1, inserted: 0, failed: 0 });
  writeFileSync(file, user('changed'));
  await scan();
  const other = file.replace('demo', 'second');
  mkdirSync(dirname(other), { recursive: true });
  writeFileSync(other, user('changed'));
  await ingestSessionMessages('second', other, 'gemini');
  expect(db().all('SELECT DISTINCT message_id FROM messages')).toHaveLength(3);
  expect(listSessions(dbPath(), 10, undefined, undefined, undefined, undefined, undefined, 'codex')).toHaveLength(0);
});

it('adopts the first URI and goes cold when parent evidence becomes available', async () => {
  await scan();
  expect(db().get('SELECT project_id FROM messages').project_id).toBeNull();
  const summaries = new Database(join(geminiRoot(), 'conversation_summaries.db'));
  summaries.exec('CREATE TABLE conversation_summaries(conversation_id, workspace_uris, parent_conversation_id)');
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run('demo', '["file:///C:/My%20Project","file:///ignored"]', 'parent');
  summaries.close();
  expect(await scan()).toMatchObject({ ingested: 1 });
  expect(db().get('SELECT * FROM messages')).toMatchObject({ project_id: 'c:/My Project', retrieval_class: 'agent' });
  expect(db().get('SELECT * FROM session_provenance')).toMatchObject({ parent_session_id: 'parent' });
  expect(listSessions(dbPath())).toHaveLength(0);
});

it('survives a changed summaries schema', async () => {
  new Database(join(geminiRoot(), 'conversation_summaries.db')).close();
  expect(await scan()).toMatchObject({ ingested: 1, failed: 0 });
  expect(db().get('SELECT * FROM messages')).toMatchObject({ project_id: null, retrieval_class: 'hot' });
  expect(db().all('SELECT * FROM ingest_watermark')).toHaveLength(0);
});

it('the bundled Stop hook acknowledges a child, records its root and ignores truncated siblings', () => {
  const invoke = (transcriptPath: string) => {
    const result = spawnSync(process.execPath, ['dist/stop-hook.js'], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEX_HOME: join(dir, 'codex') },
      input: JSON.stringify({
        conversationId: 'demo', rootConversationId: 'parent', transcriptPath,
        cwd: '/example', hookEventName: 'Stop',
      }),
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe('{}');
  };
  invoke(file.replace('_full', ''));
  expect(db().all('SELECT * FROM messages')).toHaveLength(0);
  invoke(file);
  expect(db().get('SELECT * FROM messages')).toMatchObject({ project_id: '/example', session_id: 'demo', retrieval_class: 'agent' });
  expect(db().get('SELECT * FROM session_provenance')).toMatchObject({ vendor: 'gemini', parent_session_id: 'parent' });
});

it('does not block indexing when agy holds an exclusive summaries lock', async () => {
  const summaries = new Database(join(geminiRoot(), 'conversation_summaries.db'));
  try {
    summaries.exec('CREATE TABLE conversation_summaries(conversation_id, workspace_uris, parent_conversation_id)');
    summaries.exec("INSERT INTO conversation_summaries VALUES ('demo', NULL, 'direct')");
    summaries.exec('BEGIN EXCLUSIVE');
    expect(await scan()).toMatchObject({ failed: 0, ingested: 1 });
    expect(db().get('SELECT project_id FROM messages').project_id).toBeNull();
  } finally { summaries.close(); }
  expect(db().all('SELECT * FROM ingest_watermark')).toHaveLength(0);
  expect(await scan()).toMatchObject({ ingested: 1 });
  expect(db().get('SELECT parent_session_id FROM session_provenance').parent_session_id).toBe('direct');
  expect(await scan()).toMatchObject({ unchanged: 1 });
});

it('checks a missing row again after an uncheckpointed WAL insert in the transcript tree', async () => {
  const root = geminiRoot();
  const summaries = new Database(join(root, 'conversation_summaries.db'));
  const customScan = () => mtimeScan({ roots: [{ vendor: 'gemini', root }] });
  vi.stubEnv('GEMINI_HOME', join(dir, 'different'));
  try {
    summaries.exec('PRAGMA journal_mode=WAL; CREATE TABLE conversation_summaries(conversation_id, workspace_uris, parent_conversation_id)');
    const hook = { isSubagent: true, payloadSessionId: 'root' };
    const ingest = () => ingestSessionMessages('demo', file, 'gemini', { hook });
    const parent = () => db().get('SELECT parent_session_id FROM session_provenance').parent_session_id;
    await ingest();
    expect(parent()).toBe('root');
    expect(await customScan()).toMatchObject({ ingested: 1 });
    expect(await customScan()).toMatchObject({ unchanged: 1 });
    summaries.exec("INSERT INTO conversation_summaries VALUES ('demo', NULL, 'direct')");
    expect(await customScan()).toMatchObject({ ingested: 1 });
    expect(parent()).toBe('direct');
    await ingest();
    expect(parent()).toBe('direct');
    expect(await customScan()).toMatchObject({ unchanged: 1 });
  } finally { summaries.close(); }
});
