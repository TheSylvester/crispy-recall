import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { TranscriptEntry } from '../../transcript.js';

interface Turn {
  step: number;
  role: 'user' | 'assistant';
  text: string;
  timestamp?: string;
  offset: number;
}

function parseTurn(line: string, offset: number): Turn | undefined {
  let row;
  try { row = JSON.parse(line); } catch { return; }
  if (!Number.isSafeInteger(row?.step_index) || typeof row.content !== 'string') return;
  let role: Turn['role'];
  let text: string;
  if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT') {
    role = 'user';
    // Use the outer pair only. A user can quote any of agy's tags verbatim.
    const open = '<USER_REQUEST>';
    const start = row.content.indexOf(open);
    const end = row.content.lastIndexOf('</USER_REQUEST>');
    if (start < 0 || end < start + open.length) return;
    text = row.content.slice(start + open.length, end).trim();
  } else if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
    role = 'assistant';
    text = row.content.trim();
  } else return;
  if (!text) return;
  const timestamp = typeof row.created_at === 'string' && Number.isFinite(Date.parse(row.created_at))
    ? row.created_at : undefined;
  return { step: row.step_index, role, text, timestamp, offset };
}

function readTurns(file: string): Turn[] {
  const bytes = readFileSync(file);
  const turns: Turn[] = [];
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10, start);
    const end = newline < 0 ? bytes.length : newline;
    const turn = parseTurn(bytes.toString('utf8', start, end), start);
    if (turn) turns.push(turn);
    start = end + 1;
  }
  return turns.sort((a, b) => a.step - b.step);
}

export function readGeminiEntries(file: string, sessionId: string): TranscriptEntry[] {
  return readTurns(file).map(({ step, role, text, timestamp }) => ({
    type: role, vendor: 'gemini', sessionId, timestamp,
    // Rewinds can reuse a step. Keep both versions in Recall's append-only history.
    uuid: createHash('sha256').update(JSON.stringify(['gemini', sessionId, step, role, text])).digest('hex'),
    message: { role, content: text },
  }));
}

export function readGeminiTurnContent(file: string, offset: number) {
  try {
    const turns = readTurns(file);
    const i = turns.findIndex(t => t.offset === offset && t.role === 'user');
    if (i < 0) return null;
    const responses: string[] = [];
    for (const t of turns.slice(i + 1)) {
      if (t.role === 'user') break;
      responses.push(t.text);
    }
    return { userPrompt: turns[i].text, assistantResponse: responses.join('\n\n') || null };
  } catch { return null; }
}
