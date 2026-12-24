import { describe, expect, it } from 'vitest';
import { TopN, type Scored } from '../../src/recall/top-n.js';

const sorted = (all: Scored<number>[], n: number) => all.slice().sort((a, b) => b.score - a.score).slice(0, n);

describe('TopN', () => {
  it('equals a stable sort and slice, equal scores included', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (const n of [0, 1, 1.5, 2, 7, 60, NaN]) {
      for (const size of [0, 1, 7, 14, 15, 120, 121, 500]) {
        // Few distinct scores, negatives included → many ties at the cut.
        const all = Array.from({ length: size }, (_, item) => ({ item, score: Math.floor(rand() * 9) - 4 }));
        const top = new TopN<number>(n);
        for (const x of all) top.add(x.item, x.score);
        expect(top.ranked()).toEqual(sorted(all, n));
      }
    }
  });

  it('keeps order for ascending and descending streams', () => {
    const up = Array.from({ length: 300 }, (_, item) => ({ item, score: item }));
    for (const all of [up, up.slice().reverse()]) {
      const top = new TopN<number>(10);
      for (const x of all) top.add(x.item, x.score);
      expect(top.ranked()).toEqual(sorted(all, 10));
    }
  });
});
