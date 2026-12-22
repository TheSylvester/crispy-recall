import { constants } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ELIDED_DATA, ELIDED_DATA_URI, dropImageData, readJsonlRecords } from '../../src/adapters/jsonl-records.js';
import { _resetDb, getDb } from '../../src/db.js';
import { _setTestRoot, dbPath } from '../../src/paths.js';
import { countIndexableRecords, extractEntryText, ingestSessionMessages, loadTranscriptEntries } from '../../src/recall/message-ingest.js';
import { getMessageByUuid } from '../../src/recall/message-store.js';
import { mtimeScan } from '../../src/recall/mtime-scan.js';

const MB = 1024 * 1024;
const b64 = 'iVBORw0KGgo'.repeat(500);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'recall-jsonl-records-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function write(content: string): string {
  const path = join(dir, 'transcript.jsonl');
  writeFileSync(path, content);
  return path;
}
function read(content: string): { records: unknown[]; bad: number } {
  let bad = 0;
  return { records: readJsonlRecords(write(content), () => { bad++; }), bad };
}

describe('readJsonlRecords', () => {
  it('skips empty and malformed lines, and accepts CRLF and a missing final newline', () => {
    expect(read('{"a":1}\r\n\n  \nnot json\n{"a":2}')).toEqual({ records: [{ a: 1 }, { a: 2 }], bad: 1 });
    expect(read('')).toEqual({ records: [], bad: 0 });
  });

  it('keeps multi-byte characters and newlines that sit on a chunk boundary', () => {
    // {"t":" is 6 bytes, so these pads slide a 4-byte character and the
    // newline across the 1 MB read boundary.
    for (let shift = 0; shift < 9; shift++) {
      const t = 'x'.repeat(MB - 6 - shift) + '😀é';
      expect(read(`${JSON.stringify({ t })}\n{"last":true}\n`)).toEqual({ records: [{ t }, { last: true }], bad: 0 });
    }
  });

  it('joins a line that spans several chunks', () => {
    const t = 'long '.repeat(MB);
    expect(read(`{"a":1}\n${JSON.stringify({ t })}\n{"b":2}`).records).toEqual([{ a: 1 }, { t }, { b: 2 }]);
  });

  it('throws when the file cannot be read', () => {
    expect(() => readJsonlRecords(join(dir, 'missing.jsonl'), () => {})).toThrow();
  });
});

describe('files past the V8 string limit', () => {
  it('reads a file larger than one string can hold', () => {
    const path = join(dir, 'huge.jsonl');
    const image = `${JSON.stringify({ source: { type: 'base64', data: 'A'.repeat(8 * MB) } })}\n`;
    const fd = openSync(path, 'w');
    let size = 0;
    while (size <= constants.MAX_STRING_LENGTH) size += writeSync(fd, image);
    writeSync(fd, '{"last":true}\n');
    closeSync(fd);
    const records = readJsonlRecords<Record<string, unknown>>(path, () => { throw new Error('bad line'); });
    expect(records.at(-1)).toEqual({ last: true });
    expect(records[0]).toEqual({ source: { type: 'base64', data: ELIDED_DATA } });
  }, 60_000);

  it('a line too long to decode fails the ingest: no watermark, no cleared rows', async () => {
    const restore = _setTestRoot(dir);
    _resetDb();
    const project = join(dir, 'claude', 'projects', 'p');
    mkdirSync(project, { recursive: true });
    const path = join(project, 's1.jsonl');
    writeFileSync(path, JSON.stringify({
      type: 'user', uuid: 'keep-me', sessionId: 's1', timestamp: '2026-12-22T00:00:00Z',
      message: { role: 'user', content: `durable ${'x'.repeat(2 * MB)}` },
    }));
    const decode = Buffer.prototype.toString;
    try {
      expect((await ingestSessionMessages('s1', path, 'claude')).chunksCreated).toBe(1);
      // Stand-in for a >512 MB line, which would need >1 GB of memory here.
      const spy = vi.spyOn(Buffer.prototype, 'toString').mockImplementation(function (this: Buffer, ...args) {
        if (this.length > MB) throw Object.assign(new Error('Cannot create a string longer'), { code: 'ERR_STRING_TOO_LONG' });
        return decode.apply(this, args);
      });
      try {
        expect((await ingestSessionMessages('s1', path, 'claude', { force: true })).error).toMatch('Cannot create a string');
        const scan = await mtimeScan({ roots: [{ vendor: 'claude', root: join(dir, 'claude') }] });
        expect(scan).toMatchObject({ scanned: 1, failed: 1, ingested: 0 });
      } finally { spy.mockRestore(); }
      expect(getMessageByUuid('s1', 'keep-me')?.message_text).toMatch(/^durable/);
      expect(getDb(dbPath()).all('SELECT * FROM ingest_watermark')).toEqual([]);
    } finally { _resetDb(); restore(); }
  });
});

describe('dropImageData', () => {
  it('drops Codex generated images and user_message image lists', () => {
    const uri = `data:image/png;base64,${b64}`;
    const record = {
      payload: { type: 'image_generation_call', result: b64 },
      event: { type: 'user_message', message: 'hi', images: [uri, 'https://example.com/a.png'] },
    };
    dropImageData(record);
    expect(record.payload.result).toBe(ELIDED_DATA);
    expect(record.event).toEqual({ type: 'user_message', message: 'hi', images: [ELIDED_DATA_URI, 'https://example.com/a.png'] });
  });

  it('keeps a record nested deeper than the call stack', () => {
    const depth = 100_000;
    expect(read(`{"a":1,"deep":${'['.repeat(depth)}${']'.repeat(depth)}}\n{"b":2}`)).toMatchObject({ records: [{ a: 1 }, { b: 2 }], bad: 0 });
  });

  it('drops every known image field at any depth', () => {
    const record = {
      message: { content: [{ type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }] }] },
      toolUseResult: { type: 'image', file: { type: 'image/png', base64: b64 } },
      payload: { output: [{ type: 'input_image', image_url: `data:image/png;base64,${b64}` }], item: { type: 'Extension', result: b64 } },
    };
    dropImageData(record);
    expect(record.message.content[0]!.content[0]!.source).toEqual({ type: 'base64', media_type: 'image/png', data: ELIDED_DATA });
    expect(record.toolUseResult.file.base64).toBe(ELIDED_DATA);
    expect(record.payload.output[0]!.image_url).toBe(ELIDED_DATA_URI);
    expect(record.payload.item.result).toBe(ELIDED_DATA);
  });

  it('keeps text that looks like base64, links, and other data fields', () => {
    const record = {
      text: b64, content: b64, message: b64, data: b64,
      image_url: `https://example.com/${b64}`,
      item: { type: 'Extension', result: 'a plain text result. '.repeat(200) },
      small: { type: 'base64', data: 'aGk=' },
    };
    const before = structuredClone(record);
    dropImageData(record);
    expect(record).toEqual(before);
  });
});

describe('indexed text beside images', () => {
  it('Claude: keeps ids and text', () => {
    const path = write(JSON.stringify({
      type: 'user', uuid: 'u1', sessionId: 's1', timestamp: '2026-12-22T00:00:00Z',
      message: { role: 'user', content: [
        { type: 'text', text: `look: ${b64}` },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
      ] },
    }));
    const [entry] = loadTranscriptEntries(path, 'claude', 's1');
    expect(entry!.uuid).toBe('u1');
    expect(extractEntryText(entry!)).toBe(`look: ${b64}`);
    expect(countIndexableRecords(path, 'claude', 's1')).toBe(1);
  });

  it('Codex: an image message still adapts to a base64 image block', () => {
    const path = write(JSON.stringify({
      type: 'response_item', timestamp: '2026-12-22T00:00:00Z',
      payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'what is this' },
        { type: 'input_image', image_url: `data:image/png;base64,${b64}` },
      ] },
    }));
    const [entry] = loadTranscriptEntries(path, 'codex', 's1');
    expect(extractEntryText(entry!)).toBe('what is this');
    expect(entry!.message!.content).toContainEqual({
      type: 'image', source: { type: 'base64', media_type: 'image/elided', data: ELIDED_DATA },
    });
  });
});
