import { geminiEvidence } from '../adapters/gemini/summary.js';
import { transcriptGlob } from '../paths.js';

export interface TranscriptEvidence {
  cwd?: string;
  parent?: string;
  /** Failed reads must retry unconditionally. Missing rows wait for a change. */
  status: 'found' | 'missing' | 'failed';
}

// Inject SQLite access so importing layouts on an addon-free satellite
// never pulls the local database driver into the push bundle.
export type EvidenceQuery = (path: string, sql: string, id: string) => Record<string, unknown> | undefined;

interface Layout {
  prefix: string;
  pattern: string;
  cwdInTranscript: boolean;
  canonicalRoot?: boolean;
  conversationId?: (path: string) => string | undefined;
  strictRelPath?: (rel: string) => boolean;
  evidence?: {
    read(file: string, id: string, query: EvidenceQuery): TranscriptEvidence;
    version(file: string): string;
  };
  optionalOnOldHub?: boolean;
  namedPush?: { lockWaitMs: number; proceedWithoutLock: boolean };
}

/** Paths relative to each vendor's home or mirror, in scan order. */
const definitions = {
  claude: { prefix: 'projects', pattern: '**/*.jsonl', cwdInTranscript: true },
  codex: { prefix: 'sessions', pattern: '**/*.jsonl', cwdInTranscript: true },
  gemini: {
    prefix: 'brain', pattern: '*/.system_generated/logs/transcript_full.jsonl',
    cwdInTranscript: false, canonicalRoot: true, conversationId: geminiConversationId,
    strictRelPath: rel => rel.split('/').length === 5 && !!geminiConversationId(rel),
    evidence: geminiEvidence, optionalOnOldHub: true,
    namedPush: { lockWaitMs: 5000, proceedWithoutLock: true },
  },
} satisfies Record<string, Layout>;

export const layouts: Record<keyof typeof definitions, Layout> = definitions;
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
  const { conversationId } = layouts[vendor];
  if (conversationId) return conversationId(file) ?? '';
  const base = file.split(/[\\/]/).pop()!.replace(/\.jsonl$/, '');
  if (vendor === 'codex') return base.match(/^rollout-.+-([0-9a-f-]{36})$/i)?.[1] ?? base;
  return base;
}
