/**
 * The directory walk must give exactly the paths that `glob` gave: they are the
 * watermark keys, so another spelling would ingest every transcript again. The
 * order must be the same too: the first of two copies or forks wins.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globSync } from 'glob';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { transcriptGlob } from '../../src/paths.js';
import { transcriptFiles } from '../../src/recall/transcript-files.js';
import { layouts, transcriptVendors } from '../../src/recall/transcript-layout.js';

let root: string;
const file = (...path: string[]) => {
  const p = join(root, ...path);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, '{}\n');
};
const link = (target: string[], ...path: string[]) => {
  const p = join(root, ...path);
  mkdirSync(dirname(p), { recursive: true });
  symlinkSync(join(root, ...target), p);
};
const GEMINI = ['.system_generated', 'logs', 'transcript_full.jsonl'];

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'recall-transcript-files-')); });
afterEach(() => {
  try { chmodSync(join(root, 'projects', 'locked'), 0o755); } catch { /* not made */ }
  rmSync(root, { recursive: true, force: true });
});

describe('transcriptFiles', () => {
  it.each(transcriptVendors)('gives what glob gives for %s, in its order', (vendor) => {
    for (const top of ['projects', 'sessions']) {
      file(top, 'top.jsonl');
      file(top, 'a', 'one.jsonl');
      file(top, 'a', 'subagents', 'deep', 'agent-1.jsonl');
      file(top, 'a', 'notes.md');
      file(top, 'a', '.hidden.jsonl');
      file(top, '.hidden', 'two.jsonl');
      file(top, 'folder.jsonl', 'inside.jsonl');
      file('elsewhere', 'three.jsonl');
      file('elsewhere', 'below', 'four.jsonl');
    }
    file('brain', 'c1', ...GEMINI);
    file('brain', '.c2', ...GEMINI);
    file('brain', 'c3', '.system_generated', 'logs', 'other.jsonl');
    mkdirSync(join(root, 'brain', 'c4', ...GEMINI), { recursive: true });
    file('brain', 'not-a-folder');
    file('elsewhere', 'c5', ...GEMINI);
    if (process.platform !== 'win32') {
      link(['elsewhere'], 'projects', 'linked');
      link(['projects'], 'projects', 'a', 'cycle');
      link(['elsewhere', 'three.jsonl'], 'projects', 'a', 'linked.jsonl');
      link(['nowhere'], 'projects', 'a', 'broken.jsonl');
      link(['elsewhere', 'c5'], 'brain', 'c5');
      file('projects', 'locked', 'five.jsonl');
      chmodSync(join(root, 'projects', 'locked'), 0o000);
    }

    const { prefix, pattern } = layouts[vendor];
    const expected = globSync(transcriptGlob(root, prefix, pattern), { nodir: true });
    expect(expected.length).toBeGreaterThan(0);
    expect(transcriptFiles({ vendor, root })).toEqual(expected);
  });

  it('gives nothing for a root that is not there', () => {
    for (const vendor of transcriptVendors) expect(transcriptFiles({ vendor, root: join(root, 'none') })).toEqual([]);
  });

  it('reads a root whose name has pattern characters', () => {
    root = join(root, 'a [1] {b}');
    file('projects', 'p', 'one.jsonl');
    expect(transcriptFiles({ vendor: 'claude', root })).toEqual([join(root, 'projects', 'p', 'one.jsonl')]);
    root = dirname(root);
  });
});
