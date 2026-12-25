import { afterAll, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readTail } from '../../src/read-tail.js';

const dir = mkdtempSync(join(tmpdir(), 'recall-tail-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const tail = (text: string, max: number) => { writeFileSync(join(dir, 'log'), text); return readTail(join(dir, 'log'), max); };

it('gives whole lines from the end of a file', () => {
  expect(tail('one\ntwo\nthree\n', 100)).toEqual({ text: 'one\ntwo\nthree\n', truncated: false });
  expect(tail('one\ntwo\nthree\n', 8)).toEqual({ text: 'three\n', truncated: true });
  expect(tail('one\ntwö\nthree\n', 8)).toEqual({ text: 'three\n', truncated: true }); // cut inside a character
  expect(tail('no end of line', 4)).toEqual({ text: '', truncated: true });
  expect(tail('', 4)).toEqual({ text: '', truncated: false });
  expect(() => readTail(join(dir, 'missing'), 4)).toThrow();
});
