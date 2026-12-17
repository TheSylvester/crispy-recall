/** Antigravity uses named groups of flat event arrays, unlike Claude/Codex. */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { binDir } from '../paths.js';
import { geminiHome, geminiRoot } from '../recall/transcript-roots.js';
import { backupFile, isRecallCommand, serialize, stopCommand, writeFileAtomic, type MergeResult } from './settings-merge.js';

export const GEMINI_SKILL_MARKER = '<!-- installed by crispy-recall for Antigravity CLI -->';
export const geminiHooksPath = () => join(geminiHome(), 'config', 'hooks.json');
export const geminiSkillPath = () => join(geminiHome(), 'config', 'skills', 'recall', 'SKILL.md');

interface Command { type?: string; command?: string; timeout?: number; enabled?: boolean }
interface Group { enabled?: boolean; Stop?: Command[] }
interface Config { recall?: Group; [name: string]: unknown }

function load(path: string) {
  const raw = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const config: Config = raw?.trim() ? JSON.parse(raw) : {};
  const group = config?.recall;
  if (!config || typeof config !== 'object' || Array.isArray(config) ||
      (group !== undefined && (!group || typeof group !== 'object' || Array.isArray(group))) ||
      (group?.Stop !== undefined && !Array.isArray(group.Stop))) {
    throw new Error(`Unexpected Gemini hook format in ${path}`);
  }
  return { raw, config, group: group ?? {}, stops: group?.Stop ?? [] };
}

function ours(cmd: Command): boolean {
  return cmd?.type === 'command' && isRecallCommand(cmd.command);
}

export function editGeminiHook(path: string, script?: string): MergeResult {
  const { raw, config, group, stops } = load(path);
  const existing = stops.find(ours);
  if (script) {
    const command = stopCommand(script, existing?.command);
    if (existing?.command === command && existing.timeout === 10) return { changed: false };
    if (existing) Object.assign(existing, { command, timeout: 10 });
    else stops.push({ type: 'command', command, timeout: 10 });
    group.Stop = stops;
    config.recall = group;
  } else {
    if (!existing) return { changed: false };
    group.Stop = stops.filter(cmd => !ours(cmd));
    if (!group.Stop.length) delete group.Stop;
    if (!Object.keys(group).length) delete config.recall;
  }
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
    const { group, stops } = load(paths.hooks);
    const cmd = stops.find(ours);
    const status = group.enabled === false || cmd?.enabled === false ? 'disabled'
      : !cmd ? 'missing' : cmd.command === stopCommand(join(binDir(), 'stop-hook.js'), cmd.command) ? 'ready' : 'stale';
    return { paths, skill, status, ok: true };
  } catch { return { paths, skill, status: 'invalid', ok: false }; }
}

export type GeminiStatus = NonNullable<ReturnType<typeof inspectGemini>>;

export function printGemini(status?: GeminiStatus): void {
  if (status) console.log(`Gemini:     Stop=${status.status}  skill=${status.skill ? 'present' : 'missing'}`);
}
