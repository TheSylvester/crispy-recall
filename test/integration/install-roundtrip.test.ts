/**
 * install-roundtrip — full offline install then uninstall (§7).
 *
 * Runs `runInstall({ yes, offline })` in-process against a sandboxed $HOME
 * (RECALL_HOME via _setTestRoot, CLAUDE_CONFIG_DIR for ~/.claude), with the
 * binary/model/bundles pre-staged so no real downloads happen and the GPU is
 * NVIDIA probe forced absent (Apple Silicon still uses built-in Metal).
 * Then reverses it with runUninstall and asserts a clean state.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir, platform, arch } from 'node:os';
import { _setTestRoot, binDir, modelsDir, dbPath } from '../../src/paths.js';
import { _resetDb } from '../../src/db.js';
import { stopCommand } from '../../src/installer/settings-merge.js';
import { runInstall } from '../../src/installer/install.js';
import { runUninstall } from '../../src/installer/uninstall.js';
import { geminiHooksPath, geminiSkillPath, editGeminiHook, inspectGemini } from '../../src/installer/gemini.js';
import { dirname } from 'node:path';
import { runPreflight } from '../../src/installer/preflight.js';
import { readConfig, satelliteTokenPath } from '../../src/installer/config.js';

// Metal is included in the Apple Silicon binary; only NVIDIA detection is injected.
const expectedEmbedderMode = platform() === 'darwin' && arch() === 'arm64' ? 'gpu' : 'cpu';

let recallHome: string;
let claudeDir: string;
let codexDir: string;
let distDir: string;
let restore: () => void;
let prevClaude: string | undefined;
let prevCodex: string | undefined;

function recallEntries(arr: any[]): any[] {
  return (arr ?? []).filter((e) => e.hooks?.some((h: any) => /stop-hook\.js/.test(h.command) && /recall/.test(h.command)));
}

beforeAll(() => {
  const sandbox = mkdtempSync(join(tmpdir(), 'recall-install-'));
  recallHome = join(sandbox, '.recall');
  claudeDir = join(sandbox, '.claude');
  codexDir = join(sandbox, '.codex');
  distDir = join(sandbox, 'dist');
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(distDir, { recursive: true });

  // Dummy dist bundles (the detached backfill child just `node`s recall.js).
  for (const b of ['recall.js', 'stop-hook.js', 'embed-pending.js', 'statusline.js']) {
    writeFileSync(join(distDir, b), 'process.exit(0);\n');
  }

  // Pre-stage the offline runtime (binary + model) so step 4 is a no-op.
  mkdirSync(join(recallHome, 'bin'), { recursive: true });
  mkdirSync(join(recallHome, 'models'), { recursive: true });

  vi.stubEnv('RECALL_HOME', recallHome);
  vi.stubEnv('RECALL_REMOTE_ROOT', join(sandbox, 'remote'));
  vi.stubEnv('GEMINI_HOME', join(sandbox, '.gemini'));
  expect(inspectGemini()).toBeUndefined();
  mkdirSync(join(sandbox, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(dirname(geminiSkillPath()), { recursive: true });
  writeFileSync(geminiSkillPath(), 'hand-written');
  writeFileSync(geminiHooksPath(), JSON.stringify({
    herdr: { Stop: [{ command: 'keep' }] },
    recall: { enabled: false, Stop: [{ type: 'command', command: 'node /old/.recall/bin/stop-hook.js' }] },
  }));
  restore = _setTestRoot(recallHome);
  writeFileSync(join(binDir(), 'llama-embedding'), 'dummy');
  writeFileSync(join(modelsDir(), 'nomic-embed-text-v1.5.Q8_0.gguf'), 'dummy-model');

  // Pre-seed existing Claude hooks to prove they survive.
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    hooks: {
      Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'node /pre/existing.js' }] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me' }] }],
    },
  }, null, 2));
  writeFileSync(join(codexDir, 'hooks.json'), JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/codex-existing-hook' }] }],
      PreToolUse: [{ matcher: '^Bash$', hooks: [{ type: 'command', command: 'codex-keep-me' }] }],
    },
  }, null, 2));

  prevClaude = process.env['CLAUDE_CONFIG_DIR'];
  prevCodex = process.env['CODEX_HOME'];
  process.env['CLAUDE_CONFIG_DIR'] = claudeDir;
  process.env['CODEX_HOME'] = codexDir;
  _resetDb();
});

afterAll(() => {
  vi.unstubAllEnvs();
  restore?.();
  _resetDb();
  if (prevClaude === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = prevClaude;
  if (prevCodex === undefined) delete process.env['CODEX_HOME']; else process.env['CODEX_HOME'] = prevCodex;
  const sandbox = join(recallHome, '..');
  if (existsSync(sandbox)) rmSync(sandbox, { recursive: true, force: true });
});

describe('install-roundtrip', () => {
  it('installs offline then uninstalls cleanly', async () => {
    const res = await runInstall({ yes: true, offline: true, distDir, gpuDetect: async () => false });
    expect(res.aborted).toBeFalsy();

    // ~/.recall scaffold
    for (const sub of ['bin', 'models', 'run', 'logs', 'recall.db']) {
      expect(existsSync(join(recallHome, sub))).toBe(true);
    }

    // Persist the platform verdict: built-in Metal on Apple Silicon, CPU elsewhere.
    expect(readConfig()?.embedder?.mode).toBe(expectedEmbedderMode);

    // skill installed with $RECALL_BIN substituted to the RUNNABLE form
    const skillPath = join(claudeDir, 'skills', 'recall', 'SKILL.md');
    expect(existsSync(skillPath)).toBe(true);
    const skill = readFileSync(skillPath, 'utf-8');
    // Runnable is the pinned-node form: `"<execPath>" "<binDir>/recall.js"`.
    const runnable = `"${process.execPath}" "${join(binDir(), 'recall.js')}"`;
    expect(skill).toContain(runnable);
    expect(skill).not.toContain('$RECALL_BIN'); // fully substituted

    // settings.json: recall in BOTH Stop and SubagentStop, pre-seeded survives
    const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf-8'));
    const stopRecall = recallEntries(settings.hooks.Stop);
    const subRecall = recallEntries(settings.hooks.SubagentStop);
    expect(stopRecall).toHaveLength(1);
    expect(subRecall).toHaveLength(1);
    expect(stopRecall[0].hooks[0].command).toBe(stopCommand(join(binDir(), 'stop-hook.js')));
    expect(settings.hooks.Stop.some((e: any) => e.hooks[0].command === 'node /pre/existing.js')).toBe(true);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe('echo keep-me');

    // Codex gets the same hooks and skill without clobbering existing hooks.
    expect(res.selected).toContain('codex-hook');
    const codexHooks = JSON.parse(readFileSync(join(codexDir, 'hooks.json'), 'utf-8'));
    expect(recallEntries(codexHooks.hooks.Stop)).toHaveLength(1);
    expect(recallEntries(codexHooks.hooks.SubagentStop)).toHaveLength(1);
    expect(codexHooks.hooks.Stop.some((e: any) => e.hooks[0].command === '/usr/bin/codex-existing-hook')).toBe(true);
    expect(codexHooks.hooks.PreToolUse[0].hooks[0].command).toBe('codex-keep-me');
    expect(existsSync(join(codexDir, 'skills', 'recall', 'SKILL.md'))).toBe(true);

    expect(res.selected).toEqual(expect.arrayContaining(['gemini-hook', 'gemini-skill']));
    expect(inspectGemini()?.status).toBe('disabled');
    const hooks = JSON.parse(readFileSync(geminiHooksPath(), 'utf8'));
    expect(hooks.herdr.Stop[0].command).toBe('keep');
    expect(hooks.recall.Stop).toEqual([{ type: 'command', command: stopCommand(join(binDir(), 'stop-hook.js')), timeout: 30 }]);
    expect(editGeminiHook(geminiHooksPath(), join(binDir(), 'stop-hook.js')).changed).toBe(false);
    expect(readFileSync(geminiSkillPath(), 'utf8')).toContain('Antigravity CLI');
    expect(res.report.warnings.some(w => w.check === 'gemini.skill')).toBe(true);
    const report = await runPreflight({ offline: true, gpuDetect: async () => false });
    expect(report.warnings.some(w => w.check === 'gemini.skill')).toBe(false);
    const skillDir = dirname(geminiSkillPath());
    const backup = readdirSync(skillDir).find(f => f.startsWith('SKILL.md.bak.'))!;
    expect(readdirSync(dirname(geminiHooksPath())).some(f => f.startsWith('hooks.json.bak.'))).toBe(true);

    // backup file written before the edit
    expect(readdirSync(claudeDir).some((f) => f.startsWith('settings.json.bak.'))).toBe(true);
    expect(readdirSync(codexDir).some((f) => f.startsWith('hooks.json.bak.'))).toBe(true);

    // backfill launched DETACHED by default (no foreground spinner blocked)
    expect(res.backfillPid).toBeTypeOf('number');
    expect(existsSync(join(recallHome, 'run', 'backfill.pid'))).toBe(true);

    // ---- uninstall ----
    const un = runUninstall({});
    expect(existsSync(geminiSkillPath())).toBe(false);
    expect(readFileSync(join(skillDir, backup), 'utf8')).toBe('hand-written');
    expect(JSON.parse(readFileSync(geminiHooksPath(), 'utf8'))).toEqual({
      herdr: hooks.herdr, recall: { enabled: false },
    });
    expect(existsSync(join(claudeDir, 'skills', 'recall'))).toBe(false);
    expect(existsSync(join(codexDir, 'skills', 'recall'))).toBe(false);
    const afterSettings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf-8'));
    expect(recallEntries(afterSettings.hooks.Stop ?? [])).toHaveLength(0);
    expect(afterSettings.hooks.SubagentStop).toBeUndefined();
    // other hooks still present
    expect(afterSettings.hooks.Stop.some((e: any) => e.hooks[0].command === 'node /pre/existing.js')).toBe(true);
    expect(afterSettings.hooks.PreToolUse[0].hooks[0].command).toBe('echo keep-me');
    const afterCodexHooks = JSON.parse(readFileSync(join(codexDir, 'hooks.json'), 'utf-8'));
    expect(recallEntries(afterCodexHooks.hooks.Stop ?? [])).toHaveLength(0);
    expect(afterCodexHooks.hooks.SubagentStop).toBeUndefined();
    expect(afterCodexHooks.hooks.Stop[0].hooks[0].command).toBe('/usr/bin/codex-existing-hook');
    expect(afterCodexHooks.hooks.PreToolUse[0].hooks[0].command).toBe('codex-keep-me');
    // ~/.recall intact (no --purge): DB + config survive
    expect(existsSync(dbPath())).toBe(true);
    expect(readConfig()?.embedder?.mode).toBe(expectedEmbedderMode);
    expect(un.purged).toBe(false);
  }, 30_000);

  it('warns on invalid Gemini config and still removes the satellite token', () => {
    writeFileSync(geminiHooksPath(), '{bad');
    writeFileSync(satelliteTokenPath(), 'test');
    const warn = vi.spyOn(process.stderr, 'write');
    try {
      runUninstall();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not remove Gemini hook'));
      expect(readFileSync(geminiHooksPath(), 'utf8')).toBe('{bad');
      expect(existsSync(satelliteTokenPath())).toBe(false);
    } finally { warn.mockRestore(); }
  });
});
