import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { editGeminiHook, geminiHooksPath, inspectGemini } from '../../src/installer/gemini.js';
import { runPreflight } from '../../src/installer/preflight.js';
import { isRecallCommand, mergeStopHook, removeStopHook, stopCommand } from '../../src/installer/settings-merge.js';
import * as paths from '../../src/paths.js';

const script = String.raw`C:\Users\x\.recall\bin\stop-hook.js`;
const pinned = String.raw`C:\tools\node.exe`;
const programFiles = String.raw`C:\Program Files\nodejs\node.exe`;
const manual = 'node C:/Users/x/.recall/bin/stop-hook.js';
const broken = `"${programFiles}" "${script}"`;

function runtime(platform: NodeJS.Platform, execPath: string) {
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform }, execPath: { value: execPath } }));
}

let dir: string | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('shared Stop command', () => {
  it('pins a space-free Windows node with forward slashes', () => {
    runtime('win32', pinned);
    expect(stopCommand(script)).toBe('C:/tools/node.exe C:/Users/x/.recall/bin/stop-hook.js');
  });

  it('uses PATH for Program Files and keeps quoting when the script requires it', () => {
    runtime('win32', programFiles);
    expect(stopCommand(script)).toBe(manual);
    const spaced = script.replace('Users', 'User Profiles');
    expect(stopCommand(spaced)).toBe(`"${programFiles}" "${spaced}"`);
  });

  it('keeps POSIX quoting even when both paths have no spaces', () => {
    runtime('linux', '/usr/bin/node');
    expect(stopCommand('/home/u/.recall/bin/stop-hook.js')).toBe('"/usr/bin/node" "/home/u/.recall/bin/stop-hook.js"');
  });

  it('recognizes forward slashes under a custom Windows RECALL_HOME', () => {
    runtime('win32', pinned);
    vi.spyOn(paths, 'binDir').mockReturnValue(String.raw`C:\custom\bin`);
    expect(isRecallCommand('node C:/custom/bin/stop-hook.js')).toBe(true);
    expect(isRecallCommand('node C:/foreign/bin/stop-hook.js')).toBe(false);
  });

  it.each(['settings.json', 'hooks.json'])('keeps a manual fix, heals broken quotes and uninstalls from %s', name => {
    runtime('win32', pinned);
    dir = mkdtempSync(join(tmpdir(), 'stop-command-'));
    const file = join(dir, name);
    const settings = (command: string) => {
      const entries = [{ hooks: [{ type: 'command', command }] }];
      return JSON.stringify({ hooks: { Stop: entries, SubagentStop: entries } });
    };
    writeFileSync(file, settings(manual));
    expect(mergeStopHook(file, script)).toEqual({ changed: false });
    expect(readdirSync(dir)).toEqual([name]);
    expect(readFileSync(file, 'utf8')).toBe(settings(manual));
    expect(removeStopHook(file).changed).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8')).hooks).toEqual({});

    runtime('win32', programFiles);
    writeFileSync(file, settings(broken));
    const result = mergeStopHook(file, script);
    expect(readFileSync(result.backup!, 'utf8')).toBe(settings(broken));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(settings(manual)));
    expect(mergeStopHook(file, script).changed).toBe(false);
  });

  it('keeps a manual Gemini fix current for doctor and status, heals quotes and removes only Recall', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gemini-stop-'));
    for (const key of ['RECALL_HOME', 'RECALL_REMOTE_ROOT', 'GEMINI_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
      vi.stubEnv(key, join(dir, key));
    }
    mkdirSync(join(dir, 'GEMINI_HOME', 'antigravity-cli'), { recursive: true });
    const file = geminiHooksPath();
    mkdirSync(dirname(file), { recursive: true });
    const config = (command: string) => JSON.stringify({
      recall: { Stop: [{ type: 'command', command, timeout: 10 }] }, other: { Stop: [] },
    });
    runtime('win32', pinned);
    vi.spyOn(paths, 'binDir').mockReturnValue(String.raw`C:\Users\x\.recall\bin`);
    writeFileSync(file, config(manual));
    expect(editGeminiHook(file, script)).toEqual({ changed: false });
    expect(readFileSync(file, 'utf8')).toBe(config(manual));
    expect(readdirSync(dirname(file))).toEqual(['hooks.json']);
    expect(inspectGemini()?.status).toBe('ready');
    const report = await runPreflight({ offline: true, gpuDetect: async () => false });
    expect(report.gemini?.status).toBe('ready');
    expect(editGeminiHook(file).changed).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ other: { Stop: [] } });

    writeFileSync(file, config(broken));
    expect(inspectGemini()?.status).toBe('stale');
    expect(editGeminiHook(file, script).changed).toBe(true);
    expect(inspectGemini()?.status).toBe('ready');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(config(stopCommand(script))));
  });
});
