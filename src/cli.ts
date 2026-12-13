import { readFileSync } from 'node:fs';
import { UsageBasisError } from './errors.js';
import { normalizeUsage, type NormalizeOptions } from './normalize.js';
import { defineRateCard, formatUsd, priceUsage, type RateCard } from './price.js';

/** Exit codes, so a CI step can tell "a record was refused" from "the command was misused". */
export const EXIT_OK = 0;
export const EXIT_REFUSED = 1;
export const EXIT_USAGE = 2;

export interface CliIo {
  /** Read a file as text. Path `-` means standard input. */
  readonly readText: (path: string) => string;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

export const HELP = `Usage: cache-tier-basis [options] [file.jsonl | -]

Reads JSON Lines (one JSON object per line; a single JSON object or array also
works) from a file or standard input. Each record may be a bare usage object, a
whole provider response with a "usage" field, or a wrapper with
"response.usage". Prints one JSON result per record on stdout and a summary on
stderr.

Options:
  --rates <file>      JSON rate card: { "id": "...", "usdPerMillionTokens": { ... } }.
                      Prices are yours to supply; none are built in.
  --shape <id>        Use this shape for every record instead of detecting it.
  --require-witness   Refuse records whose shape has no independent total.
  -h, --help          Show this help.

Exit codes: 0 every record normalized, 1 at least one record refused,
2 bad arguments, unreadable input, or a bad rate card.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Find the usage object inside a logged record.
 *
 * Looks for `usage`, then `response.usage`, and otherwise returns the value
 * unchanged. Those two locations are an assumption about how responses are
 * usually logged, not a provider guarantee; anything else is handed to
 * `normalizeUsage` as is, which refuses what it cannot account for.
 */
export function extractUsage(record: unknown): unknown {
  if (!isRecord(record)) return record;
  if (isRecord(record['usage'])) return record['usage'];
  const response = record['response'];
  if (isRecord(response) && isRecord(response['usage'])) return response['usage'];
  return record;
}

interface ParsedRecord {
  readonly line: number;
  readonly value?: unknown;
  readonly parseError?: string;
}

/** Split input into records. Whole-document JSON is tried first, then JSON Lines. */
export function parseRecords(text: string): ParsedRecord[] {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  try {
    const whole: unknown = JSON.parse(trimmed);
    const items = Array.isArray(whole) ? whole : [whole];
    return items.map((value, index) => ({ line: index + 1, value }));
  } catch {
    // Not one JSON document, so read it line by line.
  }
  const out: ParsedRecord[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    if (raw.trim().length === 0) return;
    try {
      out.push({ line: index + 1, value: JSON.parse(raw) as unknown });
    } catch (error) {
      out.push({ line: index + 1, parseError: error instanceof Error ? error.message : String(error) });
    }
  });
  return out;
}

/** Run the command. Returns the exit code and never calls `process.exit`. */
export function runCli(argv: readonly string[], io: CliIo): number {
  let ratesPath: string | undefined;
  let shape: string | undefined;
  let requireWitness = false;
  let input: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '-h' || arg === '--help') {
      io.stdout(HELP);
      return EXIT_OK;
    }
    if (arg === '--require-witness') {
      requireWitness = true;
    } else if (arg === '--rates' || arg === '--shape') {
      const value = argv[++i];
      if (value === undefined) {
        io.stderr(`${arg} needs a value. Run with --help for usage.`);
        return EXIT_USAGE;
      }
      if (arg === '--rates') ratesPath = value;
      else shape = value;
    } else if (arg !== '-' && arg.startsWith('-')) {
      io.stderr(`Unknown option ${arg}. Run with --help for usage.`);
      return EXIT_USAGE;
    } else if (input !== undefined) {
      io.stderr(`Only one input is read, and both ${input} and ${arg} were given.`);
      return EXIT_USAGE;
    } else {
      input = arg;
    }
  }

  let card: RateCard | undefined;
  if (ratesPath !== undefined) {
    try {
      card = defineRateCard(JSON.parse(io.readText(ratesPath)) as RateCard);
    } catch (error) {
      io.stderr(`Could not load the rate card ${ratesPath}: ${error instanceof Error ? error.message : String(error)}`);
      return EXIT_USAGE;
    }
  }

  let text: string;
  try {
    text = io.readText(input ?? '-');
  } catch (error) {
    io.stderr(`Could not read ${input ?? 'standard input'}: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_USAGE;
  }

  const options: NormalizeOptions = { ...(shape === undefined ? {} : { shape }), requireWitness };
  const records = parseRecords(text);
  let refused = 0;
  let nanodollars = 0n;

  for (const record of records) {
    try {
      if (record.parseError !== undefined) {
        throw new UsageBasisError(`Line is not valid JSON: ${record.parseError}`, 'malformedPayload');
      }
      const usage = normalizeUsage(extractUsage(record.value), options);
      const tiers: Record<string, number> = {};
      for (const quantity of usage.tiers) {
        tiers[quantity.tier] = (tiers[quantity.tier] ?? 0) + quantity.tokens;
      }
      const result: Record<string, unknown> = {
        line: record.line,
        ok: true,
        shape: usage.shapeId,
        tiers,
        totalTokens: usage.totalTokens,
        witnessChecked: usage.conservation.witnessChecked,
      };
      if (card !== undefined) {
        const priced = priceUsage(usage, card);
        nanodollars += priced.nanodollars;
        result['nanodollars'] = priced.nanodollars.toString();
        result['usd'] = formatUsd(priced.nanodollars);
      }
      io.stdout(JSON.stringify(result));
    } catch (error) {
      if (!(error instanceof UsageBasisError)) throw error;
      refused += 1;
      io.stdout(JSON.stringify({ line: record.line, ok: false, code: error.code, error: error.message }));
    }
  }

  const priced = card === undefined ? '' : `, ${formatUsd(nanodollars)} on rate card ${card.id}`;
  io.stderr(`${records.length} record(s), ${records.length - refused} normalized, ${refused} refused${priced}`);
  return refused > 0 ? EXIT_REFUSED : EXIT_OK;
}

/** The real file system and streams, used by the `cache-tier-basis` command. */
export const NODE_IO: CliIo = {
  readText: (path) => readFileSync(path === '-' ? 0 : path, 'utf8'),
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};
