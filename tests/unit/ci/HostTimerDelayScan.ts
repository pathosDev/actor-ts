/**
 * The scanner behind `HostTimerDelayRatchet.test.ts` (#1764), kept apart from
 * the test so the ledger can be regenerated from the same code the test runs.
 *
 * A host `setTimeout` / `setInterval` fires a delay past `MAX_TIMER_DELAY_MS`
 * (2^31 - 1 ms, about 24.9 days) after one millisecond — every runtime clamps
 * it, Node with only a warning.  A literal delay cannot reach that, and a
 * computed one that names `MAX_TIMER_DELAY_MS` at the call site is clamped
 * there; any other computed delay is one the reader has to trace back to a
 * validator to know it is safe.  This finds those.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPOSITORY_ROOT = join(import.meta.dir, '..', '..', '..');
const SOURCE_DIRECTORY = join(REPOSITORY_ROOT, 'src');

/** A single backslash, spelled so no shell heredoc or editor can eat it. */
const BACKSLASH = String.fromCharCode(92);

/**
 * `source` with comments and string literals replaced by spaces, character for
 * character so offsets still line up — the blanking `WallClockRatchet` uses,
 * for the same reason: a doc comment that says `setTimeout(fn, ms)` is not a
 * call.
 */
function blankNonCode(source: string): string {
  const out = source.split('');
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (character === '/' && source[index + 1] === '/') {
      while (index < source.length && source[index] !== '\n') {
        out[index] = ' ';
        index++;
      }
      continue;
    }
    if (character === '/' && source[index + 1] === '*') {
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] !== '\n') out[index] = ' ';
        index++;
      }
      if (index < source.length) {
        out[index] = ' ';
        out[index + 1] = ' ';
        index += 2;
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      const quote = character;
      out[index] = ' ';
      index++;
      while (index < source.length) {
        if (source[index] === BACKSLASH) {
          out[index] = ' ';
          if (source[index + 1] !== '\n') out[index + 1] = ' ';
          index += 2;
          continue;
        }
        if (source[index] === quote) break;
        if (source[index] !== '\n') out[index] = ' ';
        index++;
      }
      if (index < source.length) out[index] = ' ';
      index++;
      continue;
    }
    index++;
  }
  return out.join('');
}

const HOST_TIMER_CALL = /\b(?:setTimeout|setInterval)\s*\(/g;
const NUMERIC_LITERAL = /^\d[\d_]*(?:\.\d+)?(?:e\d+)?$/i;

/**
 * The top-level arguments of the call whose `(` is at `open`, as text — split
 * on commas at depth zero.  `undefined` when the parentheses never close (a
 * file the blanking left unbalanced), which counts as nothing.
 */
function argumentsAt(code: string, open: number): string[] | undefined {
  const args: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < code.length; index++) {
    const character = code[index];
    if (character === '(' || character === '[' || character === '{') depth++;
    else if (character === ')' || character === ']' || character === '}') {
      depth--;
      if (depth === 0) {
        args.push(code.slice(start, index));
        return args.map((argument) => argument.trim()).filter((argument) => argument.length > 0);
      }
    } else if (character === ',' && depth === 1) {
      args.push(code.slice(start, index));
      start = index + 1;
    }
  }
  return undefined;
}

/**
 * How many host-timer calls in `source` take a delay that is neither a numeric
 * literal nor clamped to `MAX_TIMER_DELAY_MS` where it is passed.  A call
 * without a delay argument is a zero delay and does not count.
 */
export function unclampedTimerDelaysIn(source: string): number {
  const code = blankNonCode(source);
  let count = 0;
  for (const match of code.matchAll(HOST_TIMER_CALL)) {
    const args = argumentsAt(code, match.index! + match[0].length - 1);
    if (args === undefined || args.length < 2) continue;
    const delay = args[1]!;
    if (NUMERIC_LITERAL.test(delay)) continue;
    if (delay.includes('MAX_TIMER_DELAY_MS')) continue;
    count++;
  }
  return count;
}

/** Every `.ts` this repository wrote under `src/`, `generated/` excepted. */
function sourceFiles(directory: string, found: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'generated') continue;
      sourceFiles(join(directory, entry.name), found);
      continue;
    }
    if (entry.name.endsWith('.ts')) found.push(join(directory, entry.name));
  }
  return found;
}

const relativeToRoot = (absolutePath: string): string =>
  absolutePath
    .split(BACKSLASH)
    .join('/')
    .slice(REPOSITORY_ROOT.split(BACKSLASH).join('/').length + 1);

export type FileTimers = { readonly file: string; readonly unclamped: number };

export function scanSourceTree(): FileTimers[] {
  return sourceFiles(SOURCE_DIRECTORY)
    .map(relativeToRoot)
    .sort()
    .map((file) => ({ file, unclamped: unclampedTimerDelaysIn(readFileSync(join(REPOSITORY_ROOT, file), 'utf8')) }));
}
