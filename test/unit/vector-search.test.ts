import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Mock dependencies before importing vector-search
// ---------------------------------------------------------------------------

vi.mock('../../src/recall/message-store.js', () => ({
  searchMessagesFts: vi.fn(() => []),
  searchMessagesSemantic: vi.fn(() => []),
  getEmbedVersionStats: vi.fn(() => ({ total: 0, current: 0, stale: 0, coverage: 1 })),
}));

// dualPathSearch now embeds queries through the cross-process coordinator
// (query-embed-coordinator.ts) instead of calling embed() directly — mock the
// new seam. Behavior under test is unchanged: a resolved vector enables the
// semantic path, a rejection degrades to FTS-only.
vi.mock('../../src/recall/query-embed-coordinator.js', () => ({
  coordinatedQueryEmbed: vi.fn(async () => new Float32Array(768)),
}));

vi.mock('../../src/recall/quantize.js', async () => {
  const actual = await vi.importActual('../../src/recall/quantize.js');
  return actual;
});

import { searchMessagesFts, searchMessagesSemantic } from '../../src/recall/message-store.js';
import { coordinatedQueryEmbed } from '../../src/recall/query-embed-coordinator.js';
import { dualPathSearch, recencyMultiplier } from '../../src/recall/vector-search.js';

const mockSearchFts = vi.mocked(searchMessagesFts);
const mockSearchSemantic = vi.mocked(searchMessagesSemantic);
const mockEmbed = vi.mocked(coordinatedQueryEmbed);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeFtsResult(id: string, sessionId: string, rank: number) {
  return {
    message_id: id,
    session_id: sessionId,
    message_seq: 0,
    project_id: null,
    created_at: Date.now(),
    message_role: null,
    rank,
    match_snippet: 'test snippet',
    message_preview: 'test preview',
    truncated: false,
  };
}

function makeSemanticResult(id: string, sessionId: string, score: number) {
  return {
    message_id: id,
    session_id: sessionId,
    message_seq: 0,
    project_id: null,
    created_at: Date.now(),
    message_role: null,
    rank: -score,
    match_snippet: '',
    message_preview: 'semantic preview',
    truncated: false,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('dualPathSearch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns empty results for empty query', async () => {
    const { results, semanticAvailable } = await dualPathSearch('');
    expect(results).toEqual([]);
    expect(semanticAvailable).toBe(false);
    expect(mockEmbed).not.toHaveBeenCalled();
  });

  it('returns empty results for whitespace query', async () => {
    const { results } = await dualPathSearch('   ');
    expect(results).toEqual([]);
  });

  it('returns FTS5-only results when embedding fails', async () => {
    mockEmbed.mockRejectedValueOnce(new Error('model not available'));
    mockSearchFts.mockReturnValueOnce([
      makeFtsResult('m1', 's1', -5.0),
    ]);

    const { results, semanticAvailable, ftsCount, semanticCount } = await dualPathSearch('install deps');

    expect(results).toHaveLength(1);
    expect(results[0]!.message_id).toBe('m1');
    expect(semanticAvailable).toBe(false);
    expect(ftsCount).toBe(1);
    expect(semanticCount).toBe(0);
    expect(mockSearchSemantic).not.toHaveBeenCalled();
  });

  it('runs both paths and deduplicates by message_id', async () => {
    const queryVec = new Float32Array(768);
    queryVec[0] = 1.0;
    mockEmbed.mockResolvedValueOnce(queryVec);

    // Same message found by both paths
    mockSearchFts.mockReturnValueOnce([
      makeFtsResult('m1', 's1', -5.0),
      makeFtsResult('m2', 's1', -3.0),
    ]);
    mockSearchSemantic.mockReturnValueOnce([
      makeSemanticResult('m1', 's1', 0.9),
      makeSemanticResult('m3', 's2', 0.8),
    ]);

    const { results, semanticAvailable, ftsCount, semanticCount } = await dualPathSearch('test query');

    // m1 appears in both, should be deduplicated (FTS takes priority)
    const ids = results.map(r => r.message_id);
    expect(ids).toContain('m1');
    expect(ids).toContain('m2');
    expect(ids).toContain('m3');
    // No duplicates
    expect(new Set(ids).size).toBe(ids.length);
    expect(semanticAvailable).toBe(true);
    expect(ftsCount).toBe(2);
    expect(semanticCount).toBe(2);
  });

  it('respects limit', async () => {
    mockEmbed.mockRejectedValueOnce(new Error('no model'));
    mockSearchFts.mockReturnValueOnce(
      Array.from({ length: 10 }, (_, i) =>
        makeFtsResult(`m${i}`, 's1', -(10 - i)),
      ),
    );

    const { results } = await dualPathSearch('test', { limit: 3 });
    expect(results.length).toBeLessThanOrEqual(3);
  });

  it('returns empty when no results from either path', async () => {
    mockEmbed.mockResolvedValueOnce(new Float32Array(768));
    mockSearchFts.mockReturnValueOnce([]);
    mockSearchSemantic.mockReturnValueOnce([]);

    const { results, semanticAvailable } = await dualPathSearch('anything');
    expect(results).toHaveLength(0);
    expect(semanticAvailable).toBe(true); // embed succeeded, just no matches
  });

  it('passes vendor, projectId and sessionId to both paths', async () => {
    const queryVec = new Float32Array(768);
    queryVec[0] = 1.0;
    mockEmbed.mockResolvedValueOnce(queryVec);
    mockSearchFts.mockReturnValueOnce([]);
    mockSearchSemantic.mockReturnValueOnce([]);

    await dualPathSearch('test', { vendor: 'gemini', projectId: 'proj1', sessionId: 'sess1', createdFrom: 1000, createdTo: 2000 });

    expect(mockSearchFts).toHaveBeenCalledWith(
      'test',
      expect.any(Number),
      'proj1',
      'sess1',
      undefined,
      undefined,
      // trailing projectKey (spec §4.4) — absent here, so undefined
      undefined,
      1000,
      2000,
      'gemini',
    );
    expect(mockSearchSemantic).toHaveBeenCalledWith(
      expect.any(Int8Array),
      expect.any(Number),
      expect.any(Number),
      expect.objectContaining({ vendor: 'gemini', projectId: 'proj1', sessionId: 'sess1', createdFrom: 1000, createdTo: 2000 }),
    );
  });
});

// ---------------------------------------------------------------------------
// recencyMultiplier — default off, --recent absolute
// ---------------------------------------------------------------------------

const DAY = 86_400_000;

describe('recencyMultiplier', () => {
  it('default (undefined) → 1 (off) regardless of age', () => {
    expect(recencyMultiplier(undefined, 0)).toBe(1);
    expect(recencyMultiplier(undefined, 500 * DAY)).toBe(1);
  });

  it('0 and negative decay → 1 (off)', () => {
    expect(recencyMultiplier(0, 500 * DAY)).toBe(1);
    expect(recencyMultiplier(-0.1, 500 * DAY)).toBe(1);
  });

  it('> 0 → absolute 1/(1+ageDays·decay)', () => {
    expect(recencyMultiplier(0.10, 30 * DAY)).toBeCloseTo(1 / (1 + 30 * 0.10), 10); // --recent at 30d
    expect(recencyMultiplier(0.02, 50 * DAY)).toBeCloseTo(0.5, 10);                 // legacy 0.02 = 0.5 at 50d
    expect(recencyMultiplier(0.10, 0)).toBe(1);                                     // age 0 → no penalty
  });

  it('future-dated (negative age) → 1, never Infinity or negative', () => {
    expect(recencyMultiplier(0.10, -10 * DAY)).toBe(1);   // 10d future under --recent
    expect(recencyMultiplier(0.10, -999 * DAY)).toBe(1);  // far future → still clamped, no sign flip
    expect(Number.isFinite(recencyMultiplier(0.10, -10 * DAY))).toBe(true);
  });

  it('monotonic non-increasing in age for a positive decay', () => {
    const d = 0.05;
    let prev = Infinity;
    for (const days of [0, 1, 10, 100, 1000]) {
      const r = recencyMultiplier(d, days * DAY);
      expect(r).toBeLessThanOrEqual(prev);
      prev = r;
    }
  });
});

describe('CLI recency flag (mirrors recall.ts runSearch spread)', () => {
  // Default search passes no recencyDecay → off; --recent opts into absolute 0.10.
  function resolve(o: { recent?: boolean }): number | undefined {
    const opts: { recencyDecay?: number } = { ...(o.recent ? { recencyDecay: 0.10 } : {}) };
    return opts.recencyDecay;
  }
  it('no flag → undefined (off)', () => {
    expect(resolve({})).toBeUndefined();
  });
  it('--recent → 0.10', () => {
    expect(resolve({ recent: true })).toBe(0.10);
  });
});
