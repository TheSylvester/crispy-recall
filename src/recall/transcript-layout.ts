import { transcriptGlob } from '../paths.js';

/** Paths relative to each vendor's home or mirror, in scan order. */
export const layouts = {
  claude: { prefix: 'projects', pattern: '**/*.jsonl' },
  codex: { prefix: 'sessions', pattern: '**/*.jsonl' },
  gemini: { prefix: 'brain', pattern: '*/.system_generated/logs/transcript_full.jsonl' },
} as const;

export type TranscriptVendor = keyof typeof layouts;
export const transcriptVendors = Object.keys(layouts) as TranscriptVendor[];
export interface TranscriptRoot { vendor: TranscriptVendor; root: string }

export function isTranscriptVendor(v: unknown): v is TranscriptVendor {
  return typeof v === 'string' && Object.hasOwn(layouts, v);
}

export function vendorPattern({ root, vendor }: TranscriptRoot): string {
  const { prefix, pattern } = layouts[vendor];
  return transcriptGlob(root, prefix, pattern);
}

const geminiSuffix = layouts.gemini.pattern.slice(1);

export function geminiConversationId(file: string): string | undefined {
  const path = file.replace(/\\/g, '/');
  if (!path.endsWith(geminiSuffix)) return;
  const parts = path.slice(0, -geminiSuffix.length).split('/');
  if (parts.at(-2) === layouts.gemini.prefix) return parts.at(-1);
}

export function sessionIdFromPath(file: string, vendor: TranscriptVendor): string {
  if (vendor === 'gemini') return geminiConversationId(file) ?? '';
  const base = file.split(/[\\/]/).pop()!.replace(/\.jsonl$/, '');
  if (vendor === 'codex') return base.match(/^rollout-.+-([0-9a-f-]{36})$/i)?.[1] ?? base;
  return base;
}
