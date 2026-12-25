/**
 * insertMessages keeps its rules over a long random history: forks that repeat ids,
 * transcripts that lose a part, repeated and refused rows, agent flips, replacing
 * and correcting. The hashes were frozen with the version that asked the database
 * four times for each message. A change of a rule changes them; a faster form must not.
 */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { _resetDb, getDb } from '../../src/db.js';
import { insertMessages } from '../../src/recall/message-store.js';

const FROZEN = ['9ec996639a684057', 'aaaee22421809e84', '50f91cee59eb4745', '08f40a15e57d0d7a', 'dd5f5a6f10f8e482', '69f3ea6f4c470ac3'];

let home: string, restore: () => void;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'recall-history-')); restore = _setTestRoot(home); _resetDb(); });
afterEach(() => { _resetDb(); restore(); rmSync(home, { recursive: true, force: true }); });

function random(seed: number): () => number { // mulberry32
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

interface Entry { id: string; meta: boolean; text: string; time: number }

it('gives the same tables after every step', () => {
  const rnd = random(11), below = (n: number) => Math.floor(rnd() * n);
  const db = getDb(dbPath());
  const embedSome = db.prepare(`INSERT OR IGNORE INTO message_vectors(message_id, embedding_q8, norm, quant_scale, embed_version)
    SELECT message_id, x'00', 1, 1, 3 FROM messages WHERE retrieval_class = 'hot' AND rowid % 3 != ?`);
  const files: Record<string, Entry[]> = {};
  const hash = createHash('sha256'), hashes: string[] = [];
  let next = 0, inserted = 0;
  const entry = (metaShare: number): Entry => {
    const n = next++;
    return { id: `u${n}`, meta: rnd() < metaShare, text: `word${n % 7} text ${n}`, time: rnd() < 0.03 ? NaN : 1000 + n };
  };
  for (let step = 1; step <= 1500; step++) {
    const sid = `s${below(12)}`;
    let file = files[sid] ??= [];
    const r = rnd();
    if (r < 0.05) { // a fork: the beginning of another transcript, sometimes before what is there
      const other = files[`s${below(12)}`];
      if (other) files[sid] = file = [...other.slice(0, below(other.length + 1)), ...(rnd() < 0.5 ? file : [])];
    } else if (r < 0.1) file.splice(0, below(file.length + 1));
    else if (r < 0.12 && file.length) file.push({ ...file[below(file.length)]!, time: 1000 + next });
    else if (r < 0.13) { const e = entry(0); file.push({ ...e, time: NaN }, { ...e, time: 1000 + next }); } // refused, then good
    else if (r < 0.14) file.splice(below(file.length + 1), 0, entry(0.5));
    else if (r < 0.16 && file.length) { const i = below(file.length); file[i] = { ...file[i]!, text: `changed ${step}` }; }
    for (let i = below(4); i > 0; i--) file.push(entry(0.3));

    const vendor = Number(sid.slice(1)) % 4 ? 'claude' : 'codex';
    const kind = rnd() < 0.02 ? 'agent' : 'root';
    const key = rnd() < 0.3 ? `key-${sid}` : null;
    const records = file.flatMap((e, i) => e.meta ? [] : [{
      message_id: e.id, session_id: sid, message_seq: i, message_text: e.text, project_id: key && '/p', created_at: e.time,
      message_role: 'user', retrieval_class: kind === 'agent' ? 'agent' as const : 'hot' as const, project_key: key,
    }]);
    inserted += insertMessages(records, {
      sourceMessageIds: file.map(e => e.id),
      ...(rnd() < 0.03 ? { replaceSessionId: sid } : {}),
      ...(rnd() < 0.1 ? { correct: true } : {}),
      provenance: { sessionId: sid, vendor, kind, parentSessionId: null, agentDepth: null, agentMeta: null, transcriptPath: `/x/${sid}` },
      aliases: [], adopt: { sessionId: sid, projectKey: key, projectId: key && '/p' },
    });
    if (rnd() < 0.5) embedSome.run([step % 3]);
    if (rnd() < 0.5) db.run('DELETE FROM embed_queue WHERE message_id IN (SELECT message_id FROM message_vectors)');
    hash.update(JSON.stringify([
      inserted,
      db.all('SELECT rowid, * FROM messages ORDER BY rowid'),
      db.all('SELECT message_id FROM message_vectors ORDER BY 1'),
      db.all('SELECT * FROM embed_queue ORDER BY message_id'),
      db.all('SELECT session_id, vendor, kind, transcript_path FROM session_provenance ORDER BY 1'),
      // Rounded: the last digits of a rank are those of the system's logarithm.
      db.all(`SELECT rowid, round(rank, 6) AS rank FROM messages_fts WHERE messages_fts MATCH 'word3 OR changed' ORDER BY 2, 1`),
    ]));
    if (step % 250 === 0) hashes.push(hash.copy().digest('hex').slice(0, 16));
  }
  // The history holds what it is for.
  const count = (sql: string) => db.get(sql).n as number;
  expect(count("SELECT COUNT(*) AS n FROM messages WHERE message_id LIKE 'session:%'")).toBeGreaterThan(50);
  expect(count("SELECT COUNT(*) AS n FROM messages WHERE retrieval_class = 'agent'")).toBeGreaterThan(50);
  expect(count("SELECT COUNT(*) AS n FROM messages WHERE message_text LIKE 'changed%'")).toBeGreaterThan(5);
  expect(hashes).toEqual(FROZEN);
}, 120_000);
