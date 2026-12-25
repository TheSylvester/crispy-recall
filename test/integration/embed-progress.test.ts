/** Real detached bundle: content poison and unavailable backend both terminate. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, openSync, closeSync, ftruncateSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { _resetDb, getDb } from '../../src/db.js';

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
function run(fail: boolean, sessionId?: string, opts: { bundle?: string[]; preload?: string; duringEmbed?: string; sinceScan?: number } = {}) {
  for (const name of ['llama-embedding', 'llama-server']) {
    const path = join(home, 'bin', name);
    writeFileSync(path, `#!${process.execPath}\nconst fs=require('node:fs');\n${fail ? 'process.exit(1);' : ''}\n${once(opts.duringEmbed)}\nconst a=process.argv;let p=a[a.indexOf('-p')+1];if(a.includes('-f'))p=fs.readFileSync(a[a.indexOf('-f')+1],'utf8');\nprocess.stdout.write(JSON.stringify(p.split('<#sep#>').map(()=>Array.from({length:768},(_,i)=>i===0?1:0))));\n`);
    chmodSync(path, 0o755);
  }
  // A run stays until its scan is due; only the tests about that want to wait.
  getDb(dbPath()).run("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('last_run:t2_scan', ?)", [String(Date.now() - (opts.sinceScan ?? 60_000))]);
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

  it('stays for its transcript scan when the last one is less than 20 seconds old', () => {
    missed('one');
    const start = Date.now();
    expect(run(false, undefined, { sinceScan: 18_000 }).status).toBe(0);
    expect(Date.now() - start).toBeGreaterThan(1_500);
    expect(vectorIds()).toEqual(['one']);
  });

  it('embeds what others bring while it waits', () => {
    seed('the first message '.repeat(5));
    // The scan is far away: only the look at the queue can find the message
    // that arrives after the first drain. A scan request ends the wait.
    const db = `const D=require(${JSON.stringify(require.resolve('better-sqlite3'))});const d=new D(${JSON.stringify(dbPath())});`;
    const arrive = `${db}d.prepare("INSERT INTO messages (message_id, session_id, message_seq, message_text, created_at) VALUES ('late','late-session',0,?,2)").run('the late message '.repeat(5));`
      + `const t=setInterval(()=>{if(d.prepare("SELECT 1 FROM message_vectors WHERE message_id='late'").get()){clearInterval(t);require('fs').writeFileSync(${JSON.stringify(join(home, 'run/scan-request'))},'')}},50);setTimeout(()=>process.exit(1),8000).unref()`;
    const result = run(false, undefined, {
      sinceScan: 0,
      duringEmbed: `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(arrive)}],{detached:true,stdio:'ignore'}).unref();`,
    });
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(vectorIds()).toEqual(['late', 'seed']);
  });

  it('scans at once for a hook that failed while another process held the lock', () => {
    seed('the holder works on this message '.repeat(3));
    // During the embedding: a turn is written, its Stop hook fails, and the
    // hook's child finds the lock taken.
    const exec = (args: string[], input: string) => `require('node:child_process').execFileSync(process.execPath,${JSON.stringify(args)},{input:${JSON.stringify(input)}});`;
    const start = Date.now();
    const result = run(false, undefined, {
      sinceScan: 0,
      duringEmbed: `fs.writeFileSync(${JSON.stringify(join(home, 'claude/projects/test/turn.jsonl'))},${JSON.stringify(missedTurn('turn'))});`
        + exec([join(DIST, 'stop-hook.js')], JSON.stringify({ session_id: 'turn', transcript_path: join(home, 'claude/unreadable.jsonl') }))
        + exec([EMBED_PENDING], ''),
    });
    expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(home, 'once'))).toBe(true);
    expect(vectorIds()).toEqual(['seed', 'turn']);
    expect(Date.now() - start).toBeLessThan(9_000);
    expect(existsSync(join(home, 'run/scan-request'))).toBe(false);
  });
});
