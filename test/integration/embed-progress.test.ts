/** Real detached bundle: content poison and unavailable backend both terminate. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, openSync, closeSync, ftruncateSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { _resetDb, getDb } from '../../src/db.js';
import { getUnembeddedMessages } from '../../src/recall/embed-queue.js';
import { pauseJob } from '../../src/recall/periodic.js';

let home: string, restore: () => void;
const DIST = join(__dirname, '../../dist');
const EMBED_PENDING = join(DIST, 'embed-pending.js');
const MEMORY_FIXTURE = join(__dirname, '../helpers/embedding-fixture-memory.cjs');
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'recall-embed-progress-')); restore = _setTestRoot(home); _resetDb();
  for (const sub of ['bin', 'models', 'claude/projects/test', 'codex/sessions']) mkdirSync(join(home, sub), { recursive: true });
  const fd = openSync(join(home, 'models/nomic-embed-text-v1.5.Q8_0.gguf'), 'w'); ftruncateSync(fd, 101_000_000); closeSync(fd);
});
afterEach(() => { _resetDb(); restore(); rmSync(home, { recursive: true, force: true }); });
/** Code for the fake embedder that runs in its first call only. */
const once = (code?: string) => code ? `if(!fs.existsSync(${JSON.stringify(join(home, 'once'))})){fs.writeFileSync(${JSON.stringify(join(home, 'once'))},'');${code}}` : '';
function run(fail: boolean, sessionId?: string, opts: { bundle?: string[]; preload?: string; duringEmbed?: string; eachEmbed?: string; scanPauseMs?: number } = {}) {
  for (const name of ['llama-embedding', 'llama-server']) {
    const path = join(home, 'bin', name);
    writeFileSync(path, `#!${process.execPath}\nconst fs=require('node:fs');\n${fail ? 'process.exit(1);' : ''}\n${once(opts.duringEmbed)}\n${opts.eachEmbed ?? ''}\nconst a=process.argv;let p=a[a.indexOf('-p')+1];if(a.includes('-f'))p=fs.readFileSync(a[a.indexOf('-f')+1],'utf8');\nprocess.stdout.write(JSON.stringify(p.split('<#sep#>').map(()=>Array.from({length:768},(_,i)=>i===0?1:0))));\n`);
    chmodSync(path, 0o755);
  }
  pauseJob(getDb(dbPath()), 't2_scan', opts.scanPauseMs ?? 0);
  _resetDb();
  return spawnSync(process.execPath, [...[MEMORY_FIXTURE, ...(opts.preload ? [opts.preload] : [])].flatMap(f => ['--require', f]), ...(opts.bundle ?? [EMBED_PENDING]), ...(sessionId ? [sessionId] : [])], {
    env: { ...process.env, RECALL_HOME: home, RECALL_REMOTE_ROOT: join(home, 'remote'), CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex') }, encoding: 'utf8', timeout: 10_000,
  });
}
function seed(text: string) {
  getDb(dbPath()).run('INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES (?, ?, 0, ?, 1)', ['seed', 'seed-session', text]);
}
const vectorIds = () => getDb(dbPath()).all('SELECT message_id FROM message_vectors ORDER BY message_id').map(r => r.message_id);
describe.skipIf(process.platform === 'win32')('embed-pending progress', () => {
  it('bounds zero-success retries, reaches T2 scan, exits and releases its lock', () => {
    seed('unavailable backend '.repeat(5));
    writeFileSync(join(home, 'claude/projects/test/missed.jsonl'), JSON.stringify({ type: 'user', uuid: 'missed', message: { role: 'user', content: 'hello' } }) + '\n');
    const result = run(true);
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(home, 'run/embed.lock'))).toBe(false);
    expect(getDb(dbPath()).get("SELECT message_id FROM messages WHERE message_id='missed'")).toBeTruthy();
    expect(JSON.parse(readFileSync(join(home, 'logs/embed-failure.json'), 'utf8')).attempts).toBe(3);
    const nextStop = run(false, 'seed-session');
    expect(nextStop.status, nextStop.stderr).toBe(0);
    expect(getDb(dbPath()).get("SELECT message_id FROM message_vectors WHERE message_id='seed'")).toBeUndefined();
    _resetDb();
    const attended = spawnSync(process.execPath, ['--require', MEMORY_FIXTURE, join(__dirname, '../../dist/recall.js'), 'backfill', '--auto-embed'], {
      env: { ...process.env, RECALL_HOME: home, RECALL_REMOTE_ROOT: join(home, 'remote'), CLAUDE_CONFIG_DIR: join(home, 'claude'), CODEX_HOME: join(home, 'codex') }, encoding: 'utf8', timeout: 10_000,
    });
    expect(attended.error).toBeUndefined(); expect(attended.status, attended.stderr).toBe(0);
    expect(getDb(dbPath()).get("SELECT message_id FROM message_vectors WHERE message_id='seed'"), attended.stdout + attended.stderr).toBeTruthy();
  });
  it.runIf(process.platform === 'linux').each([
    ['the drain', {}],
    ['the session of the turn', { sessionId: 'seed-session' }],
    ['a backfill', { bundle: [join(DIST, 'recall.js'), 'backfill', '--auto-embed'] }],
  ] as Array<[string, { sessionId?: string; bundle?: string[] }]>)('lets a long text wait for memory without a failure, and takes the short ones first: %s', (_, how) => {
    seed('long '.repeat(3000));
    const add = (id: string) => getDb(dbPath()).run('INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES (?, ?, 0, ?, 0)', [id, `s-${id}`, 'short text '.repeat(8)]);
    add('queued'); add('unqueued'); // the second as an older version left it: only the full check finds it
    getDb(dbPath()).run("DELETE FROM embed_queue WHERE message_id = 'unqueued'");
    const low = join(home, 'low.cjs'), calls = join(home, 'calls');
    // Little memory for the first three seconds; note what each model start gets.
    writeFileSync(low, "const os=require('node:os'),t=Date.now();os.totalmem=()=>16*1024**3;os.freemem=()=>(Date.now()-t<3000?3.4:8)*1024**3;");
    const note = `fs.appendFileSync(${JSON.stringify(calls)},String(process.argv.join(' ').length>5000?'long ':'short '));`;
    const result = run(false, how.sessionId, { preload: low, eachEmbed: note, bundle: how.bundle });
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(calls, 'utf8')).toBe('short short long ');
    expect(vectorIds()).toEqual(['queued', 'seed', 'unqueued']);
    expect(existsSync(join(home, 'logs/embed-failure.json'))).toBe(false);
    expect(existsSync(join(home, 'run/embed.lock'))).toBe(false);
  }, 15_000); // one wait step takes five seconds
  it('does not let a short reply hide the others when the turn before it makes it too long', () => {
    const insert = (id: string, session: string, seq: number, text: string, at: number) => getDb(dbPath()).run('INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES (?, ?, ?, ?, ?)', [id, session, seq, text, at]);
    insert('turn', 'a', 0, 'word '.repeat(300), 1); insert('reply', 'a', 1, 'ok', 3); insert('unqueued', 'b', 0, 'short text '.repeat(8), 2);
    getDb(dbPath()).run("DELETE FROM embed_queue WHERE message_id = 'unqueued'");
    expect(getUnembeddedMessages(80, m => m.embed_text.length <= 200).map(m => m.message_id)).toEqual(['unqueued']);
  });
  it.runIf(process.platform === 'linux')('sleeps between two looks while it waits, also when a scan is due each time', () => {
    seed('long '.repeat(3000));
    const low = join(home, 'low.cjs'), naps = join(home, 'naps');
    // Never enough memory, and a clock that makes a scan due in every round. The wait of ten minutes passes at once.
    writeFileSync(low, `const os=require('node:os'),fs=require('node:fs');os.totalmem=()=>16*1024**3;os.freemem=()=>3*1024**3;
let n=0;const now=Date.now;Date.now=()=>now()+(n+=60000);
const st=globalThis.setTimeout;globalThis.setTimeout=(f,ms,...a)=>ms===5000?(fs.appendFileSync(${JSON.stringify(naps)},'z'),st(f,0,...a)):st(f,ms,...a);`);
    const result = run(false, undefined, { preload: low });
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(naps, 'utf8')).toHaveLength(120);
    expect(vectorIds()).toEqual([]);
    expect(existsSync(join(home, 'run/embed.lock'))).toBe(false);
  }, 15_000);
  it.runIf(process.platform === 'linux')('looks at the memory again before each batch of a backfill', () => {
    seed('long '.repeat(3000));
    for (let i = 0; i < 80; i++) getDb(dbPath()).run('INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES (?, ?, 0, ?, 2)', [`m${i}`, `s${i}`, 'short text '.repeat(8)]);
    const low = join(home, 'low.cjs'), first = join(home, 'first'), long = join(home, 'long');
    // Enough memory until the first model start, then too little for three seconds.
    writeFileSync(low, `const os=require('node:os'),fs=require('node:fs');os.totalmem=()=>16*1024**3;os.freemem=()=>{let t=0;try{t=fs.statSync(${JSON.stringify(first)}).mtimeMs}catch{}return(Date.now()-t<3000?3.4:8)*1024**3};`);
    const note = `if(!fs.existsSync(${JSON.stringify(first)}))fs.writeFileSync(${JSON.stringify(first)},'');if(process.argv.some(a=>a.includes('long long'))&&!fs.existsSync(${JSON.stringify(long)}))fs.writeFileSync(${JSON.stringify(long)},String(Date.now()-fs.statSync(${JSON.stringify(first)}).mtimeMs));`;
    const result = run(false, undefined, { preload: low, eachEmbed: note, bundle: [join(DIST, 'recall.js'), 'backfill', '--auto-embed'] });
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(Number(readFileSync(long, 'utf8'))).toBeGreaterThan(3000);
    expect(vectorIds()).toHaveLength(81);
  }, 15_000);
  it('passes over long messages to the short ones behind them', () => {
    const insert = (id: string, text: string, at: number) => getDb(dbPath()).run('INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES (?, ?, 0, ?, ?)', [id, id, text, at]);
    for (let i = 0; i < 250; i++) insert(`long-${i}`, 'long '.repeat(500), 1000 + i);
    insert('short', 'short text '.repeat(8), 1);
    expect(getUnembeddedMessages(80, m => m.embed_text.length <= 1000).map(m => m.message_id)).toEqual(['short']);
    expect(getUnembeddedMessages(80)).toHaveLength(80);
  });
  it('embeds legacy NUL text through real argv transport and exits', () => {
    seed('\0' + 'legacy text '.repeat(6) + '\0poison');
    const result = run(false);
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(getDb(dbPath()).get("SELECT message_id FROM message_vectors WHERE message_id='seed'")).toBeTruthy();
    expect(existsSync(join(home, 'run/embed.lock'))).toBe(false);
  });
  // As the lock goes, another process has just ingested a message and its child
  // has seen the lock. Nothing else will come for that message.
  it.each([
    ['embed-pending', [EMBED_PENDING]],
    ['backfill', [join(DIST, 'recall.js'), 'backfill', '--auto-embed']],
  ])('%s takes a message whose own child left because the lock was still held', (_name, bundle) => {
    seed('the first message '.repeat(5));
    const late = join(home, 'late.cjs');
    const insert = `const D=require(${JSON.stringify(require.resolve('better-sqlite3'))});new D(${JSON.stringify(dbPath())}).prepare("INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES ('late','late-session',0,?,2)").run('the late message '.repeat(5))`;
    writeFileSync(late, `const fs=require('node:fs');const unlink=fs.unlinkSync;let first=true;
      fs.unlinkSync=p=>{ if(first&&String(p).endsWith('embed.lock')){first=false;require('node:child_process').execFileSync(process.execPath,['-e',${JSON.stringify(insert)}]);} return unlink(p); };`);
    const result = run(false, undefined, { bundle, preload: late });
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(vectorIds()).toEqual(['late', 'seed']);
    expect(existsSync(join(home, 'run/embed.lock'))).toBe(false);
  });

  const missed = (id: string) => writeFileSync(join(home, `claude/projects/test/${id}.jsonl`), missedTurn(id));
  const missedTurn = (id: string) => JSON.stringify({ type: 'user', uuid: id, message: { role: 'user', content: 'a turn that no hook saw '.repeat(4) } }) + '\n';

  it('scans the transcripts when a scan is due, and pauses after it', () => {
    missed('one');
    expect(run(false, undefined, { scanPauseMs: 20_000 }).status).toBe(0);
    expect(vectorIds()).toEqual([]);
    expect(run(false).status).toBe(0);
    expect(vectorIds()).toEqual(['one']);
    const next = Number(getDb(dbPath()).get("SELECT value FROM schema_meta WHERE key = 'next_run:t2_scan'").value) - Date.now();
    expect(next).toBeLessThan(10_000); // a small index is scanned at nearly every turn
  });

  it('scans while the embedder is down', () => {
    seed('unavailable backend '.repeat(5));
    missed('one');
    expect(run(true).status).toBe(0);
    expect(getDb(dbPath()).get("SELECT 1 FROM messages WHERE message_id = 'one'")).toBeTruthy();
  });

  it('scans at once for a hook that failed while another process held the lock', () => {
    seed('the holder works on this message '.repeat(3));
    // During the embedding: a turn is written, its Stop hook fails, and the
    // hook's child finds the lock taken.
    const exec = (args: string[], input: string) => `require('node:child_process').execFileSync(process.execPath,${JSON.stringify(args)},{input:${JSON.stringify(input)}});`;
    const result = run(false, undefined, {
      scanPauseMs: 30_000,
      duringEmbed: `fs.writeFileSync(${JSON.stringify(join(home, 'claude/projects/test/turn.jsonl'))},${JSON.stringify(missedTurn('turn'))});`
        + exec([join(DIST, 'stop-hook.js')], JSON.stringify({ session_id: 'turn', transcript_path: join(home, 'claude/unreadable.jsonl') }))
        + exec([EMBED_PENDING], ''),
    });
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(home, 'once'))).toBe(true);
    expect(vectorIds()).toEqual(['seed', 'turn']);
    expect(existsSync(join(home, 'run/scan-request'))).toBe(false);
  });
});
