/**
 * uninstall — cleanly reverse the install.
 *
 * Removes the recall skill, the managed Stop and SubagentStop hooks,
 * and the CLAUDE.md / AGENTS.md nudge. Leaves ~/.recall/ (DB +
 * config.json) intact unless `--purge` is passed.
 *
 * @module installer/uninstall
 */

import { editGeminiHook, GEMINI_SKILL_MARKER, geminiHooksPath, geminiSkillPath } from './gemini.js';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { removeStopHook, removeStatusLine } from './settings-merge.js';
import { clearStatuslineConfig, satelliteTokenPath } from './config.js';
import { removeNudge } from './claudemd-nudge.js';
import {
  claudeSettingsPath, claudeMdPath, claudeRecallSkillPath,
  codexHooksPath, codexAgentsPath, codexRecallSkillPath,
} from './preflight.js';
import { recallRoot } from '../paths.js';
import { closeDb } from '../db.js';
import { log } from '../log.js';

export interface UninstallOptions { purge?: boolean; json?: boolean }
export interface UninstallResult { removed: string[]; purged: boolean }

export function runUninstall(opts: UninstallOptions = {}): UninstallResult {
  const removed: string[] = [];

  // Skill directories (the recall/ folder containing SKILL.md).
  for (const skillFile of [claudeRecallSkillPath(), codexRecallSkillPath()]) {
    const dir = dirname(skillFile);
    if (existsSync(dir)) { rmSync(dir, { recursive: true, force: true }); removed.push(dir); }
  }

  // Hook entries (path-independent removal).
  for (const path of [claudeSettingsPath(), codexHooksPath()]) {
    const result = removeStopHook(path);
    if (result.changed) removed.push(path);
    if (result.backup) process.stderr.write(`Hook backup: ${result.backup}\n`);
  }

  // A hand-written Gemini skill or backup may share this directory.
  const skill = geminiSkillPath();
  if (existsSync(skill) && readFileSync(skill, 'utf8').trimEnd().endsWith(GEMINI_SKILL_MARKER)) {
    rmSync(skill);
    removed.push(skill);
  }
  const hooks = geminiHooksPath();
  try {
    const result = editGeminiHook(hooks);
    if (result.changed) removed.push(hooks);
    if (result.backup) process.stderr.write(`Hook backup: ${result.backup}\n`);
  } catch (err) {
    process.stderr.write(`Warning: could not remove Gemini hook from ${hooks}: ${err}\n`);
  }

  // CLAUDE.md / AGENTS.md nudge.
  if (removeNudge(claudeMdPath()).changed) removed.push(claudeMdPath());
  if (removeNudge(codexAgentsPath()).changed) removed.push(codexAgentsPath());

  // statusLine (Claude-only; Codex has none). Ownership via isRecallStatusLine,
  // so it cleans up even if config.json is gone. BEFORE --purge deletes ~/.recall
  // so readConfig() is still available and settings.json is left clean. The
  // config record is cleared unconditionally (even when the user had already
  // replaced recall's statusLine) so doctor/reinstall never act on a stale one.
  if (removeStatusLine(claudeSettingsPath()).changed) removed.push(claudeSettingsPath());
  clearStatuslineConfig();

  // Satellite bearer token — the only copy on this machine. Removed on a plain
  // uninstall too (not just --purge): leaving a live hub credential behind
  // after the user removed recall would be the wrong default.
  if (existsSync(satelliteTokenPath())) {
    rmSync(satelliteTokenPath(), { force: true });
    removed.push(satelliteTokenPath());
  }

  // ~/.recall/ only on --purge (includes DB + config.json).
  let purged = false;
  if (opts.purge) {
    closeDb(); // release the sqlite handle before removing the tree
    if (existsSync(recallRoot())) { rmSync(recallRoot(), { recursive: true, force: true }); removed.push(recallRoot()); }
    purged = true;
  }

  log({ source: 'installer/uninstall', level: 'info', summary: `uninstall removed ${removed.length} targets (purge=${purged})` });
  return { removed, purged };
}
