/**
 * Embed memory — on the processor alone, embed only what the free memory holds.
 *
 * Without a graphics card the model needs memory with the square of the tokens it
 * takes at once. Measured on Linux (peak of the child): 0.4 GB for 480 tokens,
 * 0.7 for 2,000, 1.5 for 4,000, 4.5 for 8,000. Two such children used up a 14 GB
 * machine, and the memory guard of the system killed processes of others.
 *
 * What does not fit stays in embed_queue: it is no failure, and a later round or
 * run takes it. Other systems keep the old behaviour until it is measured there.
 *
 * @module recall/embed-memory
 */

import { platform, totalmem } from 'node:os';
import { log } from '../log.js';
import { DOC_PREFIX, MAX_EMBED_CHARS } from './embed-config.js';
import { availableMemory } from './available-memory.js';
import type { UnembeddedMessage } from './embed-queue.js';
import { MAX_CONTEXT, disposeEmbedder, maxTokens, usesGpu } from './embedder.js';

const GB = 1024 ** 3;
const MODEL_BYTES = 0.45 * GB;
const BYTES_PER_SQUARE_TOKEN = 68;
/** Stays free for everybody else. */
const RESERVE_BYTES = 1.5 * GB;
/** A machine this small never has the reserve for a long text: no guard, or that text would wait for good. */
const MAX_SHARE_OF_MACHINE = 0.75;

/** Free memory that must be there before `tokens` are embedded at once. */
export function memoryFor(tokens: number): number {
  return RESERVE_BYTES + MODEL_BYTES + BYTES_PER_SQUARE_TOKEN * Math.min(tokens, MAX_CONTEXT) ** 2;
}

const guarded = () => platform() === 'linux' && !usesGpu() && memoryFor(MAX_CONTEXT) <= MAX_SHARE_OF_MACHINE * totalmem();
const tokensOf = (m: UnembeddedMessage) => maxTokens(DOC_PREFIX + m.embed_text.trim().slice(0, MAX_EMBED_CHARS));

/** The messages, in their order, that fit into `free` bytes together: a one-shot child takes them all at once. */
export function selectFitting(messages: UnembeddedMessage[], free: number): UnembeddedMessage[] {
  let tokens = 0;
  return messages.filter((m) => {
    const sum = tokens + tokensOf(m);
    if (memoryFor(sum) > free) return false;
    tokens = sum;
    return true;
  });
}

/** Those of `messages` that may be embedded now; none when even the shortest must wait. */
export async function fittingNow(messages: UnembeddedMessage[]): Promise<UnembeddedMessage[]> {
  if (messages.length === 0 || !guarded()) return messages;
  let now = selectFitting(messages, availableMemory());
  if (now.length < messages.length) {
    // An idle server keeps the memory of the longest text it had.
    await disposeEmbedder();
    now = selectFitting(messages, availableMemory());
  }
  if (now.length === 0) {
    log({ source: 'recall:embed', level: 'info', summary: `${messages.length} messages wait for memory: ${(availableMemory() / GB).toFixed(1)} GB free` });
  }
  return now;
}

const WAIT_STEP_MS = 5_000;
const WAIT_LIMIT_MS = 10 * 60_000;

/** Bounds the wait of one run. The messages stay in the queue for the next one. */
export class MemoryWait {
  private since: number | null = null;

  /** Call it when messages were embedded. */
  reset(): void { this.since = null; }

  /** Waits a step. False when the run has waited long enough. */
  async step(): Promise<boolean> {
    this.since ??= Date.now();
    if (Date.now() - this.since >= WAIT_LIMIT_MS) return false;
    await new Promise(r => setTimeout(r, WAIT_STEP_MS));
    return true;
  }
}
