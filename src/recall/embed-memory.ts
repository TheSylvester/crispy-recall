/**
 * Embed memory — on the processor alone, embed only what the free memory holds.
 *
 * Without a graphics card the model needs memory with the square of the tokens it
 * takes at once. Measured on Linux (peak of the child, and of the server for its
 * longest text): 0.6 GB at the full context with a short text, 1.5 GB for 4,000
 * tokens, 4.5 for 8,000. Two such children used up a 14 GB machine, and the memory
 * guard of the system killed processes of others.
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
import { getUnembeddedMessages, type UnembeddedMessage } from './embed-queue.js';
import { MAX_CONTEXT, disposeEmbedder, maxTokens, usesGpu } from './embedder.js';

const GB = 1024 ** 3;
/** The model with the buffers of the full context: the server always has them. */
const MODEL_BYTES = 0.65 * GB;
const BYTES_PER_SQUARE_TOKEN = 62;
/** Stays free for everybody else: a bit more than the 15% at which our earlyoom ends processes. */
const reserveBytes = () => 0.16 * totalmem();

/** Free memory that must be there before `tokens` are embedded at once. */
export function memoryFor(tokens: number): number {
  return reserveBytes() + MODEL_BYTES + BYTES_PER_SQUARE_TOKEN * Math.min(tokens, MAX_CONTEXT) ** 2;
}

/** True where the memory decides. Each batch then needs its own look at it. */
export const isMemoryGuarded = (): boolean => platform() === 'linux' && !usesGpu();

/** How many tokens may be embedded at once now. */
export function tokenBudget(): number {
  if (!isMemoryGuarded()) return Infinity;
  const free = availableMemory();
  if (memoryFor(MAX_CONTEXT) <= free) return Infinity;
  return Math.floor(Math.sqrt(Math.max(0, free - reserveBytes() - MODEL_BYTES) / BYTES_PER_SQUARE_TOKEN));
}

const tokensOf = (m: UnembeddedMessage) => maxTokens(DOC_PREFIX + m.embed_text.trim().slice(0, MAX_EMBED_CHARS));

/** The messages, in their order, that fit together: a one-shot child takes them all at once. */
export function selectFitting(messages: UnembeddedMessage[], budget: number): UnembeddedMessage[] {
  let left = budget;
  return messages.filter((m) => {
    const tokens = tokensOf(m);
    if (tokens > left) return false;
    left -= tokens;
    return true;
  });
}

function readFitting(limit: number): UnembeddedMessage[] {
  const budget = tokenBudget();
  return selectFitting(getUnembeddedMessages(limit, m => tokensOf(m) <= budget), budget);
}

/** True when something waits that may be embedded now. */
export const canEmbedNow = (): boolean => readFitting(1).length > 0;

/**
 * The next messages that may be embedded now. `mustWait` says that there are
 * others, and that the memory does not hold any of them.
 */
export async function nextEmbedBatch(limit: number): Promise<{ batch: UnembeddedMessage[]; mustWait: boolean }> {
  let batch = readFitting(limit);
  if (batch.length > 0 || getUnembeddedMessages(1).length === 0) return { batch, mustWait: false };
  // An idle server keeps the memory of the longest text it had.
  await disposeEmbedder();
  batch = readFitting(limit);
  return { batch, mustWait: batch.length === 0 };
}

const WAIT_STEP_MS = 5_000;
const WAIT_LIMIT_MS = 10 * 60_000;

/** All waits of one run together. Then the lock goes, and the messages stay in the queue. */
export class MemoryWait {
  private waitedMs = 0;

  /** Waits a step. False when the run has waited long enough. */
  async step(): Promise<boolean> {
    if (this.waitedMs >= WAIT_LIMIT_MS) {
      log({ source: 'recall:embed', level: 'info', summary: `Long messages stay in the queue: ${(availableMemory() / GB).toFixed(1)} GB free is too little without a graphics card` });
      return false;
    }
    this.waitedMs += WAIT_STEP_MS;
    await new Promise(r => setTimeout(r, WAIT_STEP_MS));
    return true;
  }
}
