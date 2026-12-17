import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { binDir } from '../paths.js';
import { backupFile } from './settings-merge.js';
import { stableNodePath } from './stable-node.js';

/** Resolve the SKILL.md template across bundled + source layouts. */
function resolveTemplatePath(explicit?: string): string {
  if (explicit && existsSync(explicit)) return explicit;
  const here = __dirname;
  const candidates = [
    join(here, 'SKILL.md.template'),               // bundled: copied next to recall.js
    join(here, '..', 'skill', 'SKILL.md.template'), // dist/ sibling skill/
    join(here, '..', '..', 'skill', 'SKILL.md.template'), // source: src/installer/
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[candidates.length - 1]!;
}

/** The directly-runnable command the skill body uses (NOT a bare path).
 *  Pins the installing Node via stableNodePath — same ABI-lock reasoning as the
 *  Stop hook command (settings-merge.ts): the CLI bundle loads the ABI-locked
 *  better_sqlite3.node and must run under the Node it was built for, but pinned
 *  to the upgrade-stable shim (not the Cellar path brew upgrade deletes). Both
 *  paths are quoted (spaces in ~/.recall / user home). */
function recallBinCommand(): string {
  return `"${stableNodePath()}" "${join(binDir(), 'recall.js')}"`;
}

// ---------------------------------------------------------------------------
// Filesystem-edit helpers
// ---------------------------------------------------------------------------

/** Render the recall skill from the template with $RECALL_BIN substituted. */
export function skillBody(explicit?: string, marker = ''): string {
  const templatePath = resolveTemplatePath(explicit);
  const template = readFileSync(templatePath, 'utf-8');
  return template.replaceAll('$RECALL_BIN', () => recallBinCommand()) + (marker ? `\n${marker}\n` : '');
}

export function writeSkill(targetPath: string, explicit?: string, marker = ''): boolean {
  const body = skillBody(explicit, marker);
  mkdirSync(dirname(targetPath), { recursive: true });
  if (existsSync(targetPath)) {
    if (readFileSync(targetPath, 'utf-8') === body) return false;
    backupFile(targetPath);
  }
  writeFileSync(targetPath, body);
  return true;
}
