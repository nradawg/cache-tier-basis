import { describe, expect, it } from 'vitest';
import {
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE,
  extractUsage,
  parseRecords,
  runCli,
  type CliIo,
} from '../src/index.js';

const OPENAI_RESPONSE = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  usage: {
    prompt_tokens: 10000,
    completion_tokens: 100,
    total_tokens: 10100,
    prompt_tokens_details: { cached_tokens: 8000 },
  },
};
const ANTHROPIC_RESPONSE = {
  id: 'msg_1',
  type: 'message',
  usage: {
    input_tokens: 2000,
    cache_read_input_tokens: 8000,
    cache_creation_input_tokens: 0,
    output_tokens: 100,
  },
};
const RATES = JSON.stringify({
  id: 'test-card',
  usdPerMillionTokens: { input_uncached: 2.5, cache_read: 0.25, cache_write_5m: 3.125, output_text: 10 },
});

function run(argv: string[], files: Record<string, string>) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    readText: (path) => {
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT: ${path}`);
      return text;
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  };
  const code = runCli(argv, io);
  const rows = code === EXIT_USAGE || argv.includes('--help') ? [] : out.map((line) => JSON.parse(line) as Record<string, any>);
  return { code, out, err, rows };
}

describe('extractUsage', () => {
  it('pulls usage out of a whole response', () => {
    expect(extractUsage(OPENAI_RESPONSE)).toBe(OPENAI_RESPONSE.usage);
  });
  it('pulls usage out of a response wrapper', () => {
    expect(extractUsage({ type: 'response.completed', response: ANTHROPIC_RESPONSE })).toBe(
      ANTHROPIC_RESPONSE.usage,
    );
  });
  it('returns a bare usage object and non-objects unchanged', () => {
    expect(extractUsage(ANTHROPIC_RESPONSE.usage)).toBe(ANTHROPIC_RESPONSE.usage);
    expect(extractUsage('nope')).toBe('nope');
  });
});

describe('parseRecords', () => {
  it('reads JSON Lines, skipping blank lines and keeping line numbers', () => {
    const records = parseRecords('{"a":1}\n\n{"b":2}\n');
    expect(records.map((r) => r.line)).toEqual([1, 3]);
  });
  it('reads a single document or an array', () => {
    expect(parseRecords('{\n "a": 1\n}')).toHaveLength(1);
    expect(parseRecords('[{"a":1},{"b":2}]')).toHaveLength(2);
    expect(parseRecords('  \n')).toHaveLength(0);
  });
  it('reports a bad line without losing the good ones', () => {
    const records = parseRecords('{"a":1}\n{oops\n{"b":2}');
    expect(records[1]?.parseError).toBeDefined();
    expect(records).toHaveLength(3);
  });
});

describe('runCli', () => {
  const jsonl = `${JSON.stringify(OPENAI_RESPONSE)}\n${JSON.stringify(ANTHROPIC_RESPONSE)}\n`;

  it('normalizes whole responses from both providers to the same tiers and exits 0', () => {
    const { code, rows, err } = run(['log.jsonl'], { 'log.jsonl': jsonl });
    expect(code).toBe(EXIT_OK);
    expect(rows[0]?.shape).toBe('openai.chat.v1');
    expect(rows[1]?.shape).toBe('anthropic.messages.v1');
    for (const row of rows) {
      expect(row.tiers.input_uncached).toBe(2000);
      expect(row.tiers.cache_read).toBe(8000);
      expect(row.tiers.output_text).toBe(100);
    }
    expect(rows[0]?.witnessChecked).toBe(true);
    expect(rows[1]?.witnessChecked).toBe(false);
    expect(err.join('\n')).toContain('2 record(s), 2 normalized, 0 refused');
  });

  it('reads standard input when no file is given', () => {
    expect(run([], { '-': jsonl }).code).toBe(EXIT_OK);
  });

  it('prices with a caller supplied rate card', () => {
    const { code, rows, err } = run(['--rates', 'r.json', 'log.jsonl'], { 'log.jsonl': jsonl, 'r.json': RATES });
    expect(code).toBe(EXIT_OK);
    // 2000 * 2.5 + 8000 * 0.25 + 100 * 10 per million = 0.008
    expect(rows[0]?.nanodollars).toBe('8000000');
    expect(rows[1]?.usd).toBe('$0.008000');
    expect(err.join('\n')).toContain('$0.016000 on rate card test-card');
  });

  it('exits 1 and names the code when a record is refused, still printing the rest', () => {
    const bad = { usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 999, prompt_tokens_details: { cached_tokens: 5 } } };
    const { code, rows } = run(['-'], { '-': `${JSON.stringify(bad)}\n{not json\n${JSON.stringify(ANTHROPIC_RESPONSE)}` });
    expect(code).toBe(EXIT_REFUSED);
    expect(rows[0]).toMatchObject({ line: 1, ok: false, code: 'conservationFailed' });
    expect(rows[1]).toMatchObject({ line: 2, ok: false, code: 'malformedPayload' });
    expect(rows[2]).toMatchObject({ line: 3, ok: true });
  });

  it('exits 1 under --require-witness for a shape with no independent total', () => {
    const { code, rows } = run(['--require-witness', 'a.jsonl'], { 'a.jsonl': JSON.stringify(ANTHROPIC_RESPONSE) });
    expect(code).toBe(EXIT_REFUSED);
    expect(rows[0]?.ok).toBe(false);
  });

  it('honours --shape and refuses an unknown one per record', () => {
    expect(run(['--shape', 'anthropic.messages.v1', 'a'], { a: JSON.stringify(ANTHROPIC_RESPONSE) }).code).toBe(EXIT_OK);
    const { code, rows } = run(['--shape', 'nope', 'a'], { a: JSON.stringify(ANTHROPIC_RESPONSE) });
    expect(code).toBe(EXIT_REFUSED);
    expect(rows[0]?.code).toBe('unknownShape');
  });

  it('exits 2 on bad arguments, a missing file, or a bad rate card', () => {
    expect(run(['--bogus'], {}).code).toBe(EXIT_USAGE);
    expect(run(['--rates'], {}).code).toBe(EXIT_USAGE);
    expect(run(['a', 'b'], { a: '{}', b: '{}' }).code).toBe(EXIT_USAGE);
    expect(run(['missing.jsonl'], {}).code).toBe(EXIT_USAGE);
    expect(run(['--rates', 'r.json', 'a'], { a: jsonl, 'r.json': '{"id":"","usdPerMillionTokens":{}}' }).code).toBe(EXIT_USAGE);
  });

  it('prints help and exits 0', () => {
    const { code, out } = run(['--help'], {});
    expect(code).toBe(EXIT_OK);
    expect(out.join('\n')).toContain('Exit codes');
  });
});
