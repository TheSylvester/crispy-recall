/**
 * TopN — keep the N highest-scored items of a stream in bounded memory.
 *
 * Gives exactly what a stable descending sort of the whole stream followed by
 * `slice(0, n)` gives, equal scores included (earlier items rank first).
 *
 * @module recall/top-n
 */

export interface Scored<T> { item: T; score: number }

export class TopN<T> {
  private kept: Scored<T>[] = [];
  /** Score of the current Nth item; a later item must beat it to enter. */
  private floor = -Infinity;

  private readonly n: number;

  constructor(n: number) {
    this.n = Math.max(0, Math.trunc(n) || 0); // as `slice(0, n)` reads n ≥ 0
  }

  /** True when an item with this score cannot enter any more. */
  rejects(score: number): boolean {
    // An unfilled list takes every score; `floor` applies only once N are held.
    return this.floor !== -Infinity && score <= this.floor;
  }

  add(item: T, score: number): void {
    if (this.rejects(score)) return;
    this.kept.push({ item, score });
    if (this.kept.length >= Math.max(2 * this.n, 1)) this.trim();
  }

  ranked(): Scored<T>[] {
    this.trim();
    return this.kept.slice();
  }

  private trim(): void {
    // Array sort is stable, and kept items precede later arrivals, so ties
    // stay in stream order.
    this.kept.sort((a, b) => b.score - a.score);
    if (this.kept.length > this.n) this.kept.length = this.n;
    if (this.n > 0 && this.kept.length === this.n) this.floor = this.kept[this.n - 1]!.score;
  }
}
