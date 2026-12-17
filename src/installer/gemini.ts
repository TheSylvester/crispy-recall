/** Antigravity uses named groups of flat event arrays, unlike Claude/Codex. */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { binDir } from '../paths.js';
import { geminiHome, geminiRoot } from '../recall/transcript-roots.js';
import { backupFile, isRecallCommand, parseTolerant, serialize, stopCommand, writeFileAtomic, type MergeResult } from './settings-merge.js';

export const GEMINI_SKILL_MARKER = '<!-- installed by crispy-recall for Antigravity CLI -->';
export const geminiHooksPath = () => join(geminiHome(), 'config', 'hooks.json');
export const geminiSkillPath = () => join(geminiHome(), 'config', 'skills', 'recall', 'SKILL.md');

interface Command { type?: string; command?: string; timeout?: number; enabled?: boolean }
interface Group { enabled?: boolean; Stop?: Command[] }
interface Config { recall?: Group; [name: string]: unknown }

function load(path: string) {
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const config: Config = raw?.trim() ? parseTolerant(raw) : {};
  const group = config?.recall;
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      (group !== undefined && (!group || typeof group !== 'object' || Array.isArray(group))) ||
      (group?.Stop !== undefined && !Array.isArray(group.Stop))) {
    throw new Error(`Unexpected Gemini hook format in ${path}`);
  }
  const groups = Object.values(config).filter((g): g is Group =>
    !!g && typeof g === 'object' && Array.isArray((g as Group).Stop));
  // Prefer a user-placed command over the redundant one older installs added.
  const owner = groups.find(g => g !== group && g.Stop?.some(ours)) ?? group;
  return { raw, config, groups, owner, existing: owner?.Stop?.find(ours) };
}

function ours(cmd: Command): boolean {
  return cmd?.type === 'command' && isRecallCommand(cmd.command);
}

export function editGeminiHook(path: string, script?: string): MergeResult {
  const { raw, config, groups, existing } = load(path);
  const before = JSON.stringify(config);
  if (script) {
    const command = stopCommand(script, existing?.command, 'cmd');
    const copies = config.recall?.Stop?.filter(ours) ?? [];
    const timeout = Math.max(30, ...[existing, ...copies].map(c => typeof c?.timeout === 'number' ? c.timeout : 0));
    if (existing) Object.assign(existing, { command, timeout });
    else {
      const group = config.recall ??= {};
      (group.Stop ??= []).push({ type: 'command', command, timeout });
    }
  }
  for (const group of groups) {
    if (script && (group !== config.recall || !existing)) continue;
    if (!group.Stop?.some(ours)) continue;
    group.Stop = group.Stop.filter(cmd => !ours(cmd) || (script && cmd === existing));
    if (!group.Stop.length) delete group.Stop;
    if (group === config.recall && !Object.keys(group).length) delete config.recall;
  }
  if (before === JSON.stringify(config)) return { changed: false };
  mkdirSync(dirname(path), { recursive: true });
  const backup = raw === null ? undefined : backupFile(path);
  writeFileAtomic(path, serialize(config, raw));
  return { changed: true, backup };
}

export function inspectGemini() {
  const dir = geminiRoot();
  try { if (!statSync(dir).isDirectory()) return; } catch { return; }
  const paths = { dir, hooks: geminiHooksPath(), skillFile: geminiSkillPath() };
  const skill = existsSync(paths.skillFile);
  try {
    const { owner, existing: cmd } = load(paths.hooks);
    const status = owner?.enabled === false || cmd?.enabled === false ? 'disabled'
      : !cmd ? 'missing' : cmd.command === stopCommand(join(binDir(), 'stop-hook.js'), cmd.command, 'cmd') ? 'ready' : 'stale';
    return { paths, skill, status, ok: true };
  } catch { return { paths, skill, status: 'invalid', ok: false }; }
}

export type GeminiStatus = NonNullable<ReturnType<typeof inspectGemini>>;

export function printGemini(status?: GeminiStatus): void {
  if (status) console.log(`Gemini:     Stop=${status.status}  skill=${status.skill ? 'present' : 'missing'}`);
}
