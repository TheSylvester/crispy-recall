/**
 * The transcript files under a vendor root: what the glob
 * `<root>/<prefix>/<pattern>` gives, by a plain directory walk. The scan runs
 * after every turn, and with 37,000 files `glob` took most of its time.
 *
 * It keeps glob's rules, because its paths are the watermark keys: a wildcard
 * passes over names that start with a dot, an unreadable folder counts as
 * empty, and `**` ends at a linked folder — only what lies directly in that
 * folder still matches, so a link cycle is no trap. Letter case counts except on
 * macOS and Windows.
 *
 * The order is that of `globSync`: the files of a folder first, then its
 * subfolders, both from the last directory entry to the first. It decides which
 * of two copies of a session is listed, and which of two forks is ingested first
 * and keeps the plain message id.
 *
 * @module recall/transcript-files
 */

import { lstatSync, readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { layouts, type TranscriptRoot } from './transcript-layout.js';

export function transcriptFiles({ root, vendor }: TranscriptRoot): string[] {
  const { prefix, pattern } = layouts[vendor];
  const files: string[] = [];
  walk(join(root, prefix), pattern.split('/'), files);
  return files;
}

/** Segments are `**`, `*`, `*<ending>` or a literal name. */
function walk(dir: string, segments: string[], files: string[]): void {
  const globstar = segments[0] === '**';
  const [name, ...below] = (globstar ? segments.slice(1) : segments) as [string, ...string[]];

  if (!name.startsWith('*')) {
    const path = join(dir, name);
    if (below.length > 0) walk(path, below, files);
    else if (isFile(path)) files.push(path);
    return;
  }

  let entries: Dirent[];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const folders: Array<[path: string, segments: string[]]> = [];
  for (const entry of entries.reverse()) {
    if (entry.name.startsWith('.')) continue;
    const path = join(dir, entry.name);
    const isFolder = entry.isDirectory();
    const isLink = entry.isSymbolicLink();
    if (foldCase(entry.name).endsWith(name.slice(1))) {
      if (below.length === 0) { if (!isFolder) files.push(path); }
      else if (isFolder || isLink) folders.push([path, below]);
    }
    if (globstar && isFolder) folders.push([path, segments]);
    if (globstar && isLink) folders.push([path, segments.slice(1)]);
  }
  for (const [path, rest] of folders) walk(path, rest, files);
}

const foldCase = (name: string): string =>
  process.platform === 'darwin' || process.platform === 'win32' ? name.toLowerCase() : name;

function isFile(path: string): boolean {
  try { return !lstatSync(path).isDirectory(); } catch { return false; }
}
