/**
 * Structural scanning over JSON text. These helpers answer one question: where
 * does the first top level value end, and is there anything after it.
 *
 * None of this is a parser, deliberately. The same buffer can be a prefix of a
 * value (arguments still streaming), two values back to back (two calls fused
 * into one buffer), or one value with a syntax error inside it. A parser
 * collapses all three into "invalid JSON", which is the wrong diagnosis for two
 * of them: a truncated stream should be retried, a fused buffer is an assembly
 * bug, and only the third is the model's fault.
 */

const WHITESPACE = new Set([' ', '\t', '\n', '\r']);

export interface ValueScan {
  /** True when a first top level value was found and closed. */
  complete: boolean;
  /** Offset just past the end of that value, or -1 when it never closed. */
  end: number;
  /** Offset of the first non whitespace character after the value, or -1. */
  trailing: number;
  /** True when the text is empty or nothing but whitespace. */
  empty: boolean;
}

/** True when the text is empty or nothing but whitespace. */
export function isBlank(text: string): boolean {
  return skipWhitespace(text, 0) >= text.length;
}

/**
 * True when a character can open a JSON value. Used to tell a second value apart
 * from stray closing punctuation, which matters because those two situations
 * have different causes and different fixes.
 */
export function beginsValue(ch: string): boolean {
  return (
    ch === '{' ||
    ch === '[' ||
    ch === '"' ||
    ch === '-' ||
    ch === 't' ||
    ch === 'f' ||
    ch === 'n' ||
    (ch >= '0' && ch <= '9')
  );
}

function skipWhitespace(text: string, from: number): number {
  let i = from;
  while (i < text.length && WHITESPACE.has(text[i] as string)) i++;
  return i;
}

/**
 * Scan the first top level JSON value in `text`. Strings are tracked so a brace
 * inside an argument value does not move the nesting depth, and escapes are
 * tracked so a backslash before a quote does not close a string early. Both are
 * the difference between finding a real value boundary and finding one inside a
 * city name.
 */
export function scanFirstValue(text: string, from = 0): ValueScan {
  const start = skipWhitespace(text, from);
  if (start >= text.length) return { complete: false, end: -1, trailing: -1, empty: true };

  const first = text[start] as string;
  const end =
    first === '{' || first === '['
      ? scanContainer(text, start)
      : first === '"'
        ? scanString(text, start)
        : scanBareToken(text, start);

  if (end < 0) return { complete: false, end: -1, trailing: -1, empty: false };
  const after = skipWhitespace(text, end);
  return { complete: true, end, trailing: after < text.length ? after : -1, empty: false };
}

function scanContainer(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
      // A closer that drives the depth below zero is malformed text, not a value
      // boundary. Reporting it as one would split a broken value into two and
      // blame the merge for something the model did.
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function scanString(text: string, start: number): number {
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i] as string;
    if (escaped) escaped = false;
    else if (ch === '\\') escaped = true;
    else if (ch === '"') return i + 1;
  }
  return -1;
}

/**
 * Numbers, true, false and null have no closing character, so the only way to
 * know one ended is to reach whitespace, a structural character, or the end of
 * the text. Reaching the end counts as complete, which is the one place this
 * scanner is optimistic. Tool arguments are objects in every dialect this
 * targets, so a bare top level token is already unusual.
 */
function scanBareToken(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const ch = text[i] as string;
    // A terminator in the first position means the text opens with punctuation
    // that cannot begin a value, so there is no first value to report rather
    // than a value of length zero.
    if (WHITESPACE.has(ch) || ch === ',' || ch === '}' || ch === ']') return i === start ? -1 : i;
  }
  return text.length;
}

/**
 * The streaming form of the same scan, fed one fragment at a time. Rescanning
 * the whole buffer after every fragment is quadratic, and argument buffers
 * arrive in hundreds of fragments, so the boundary has to be found incrementally
 * to be found during the stream at all rather than only at the end.
 */
export class ValueBoundaryScanner {
  private depth = 0;
  private inString = false;
  private escaped = false;
  private mode: 'pending' | 'container' | 'string' | 'bare' = 'pending';
  private offset = 0;
  private closedAt = -1;
  private trailingAt = -1;

  push(fragment: string): void {
    for (let i = 0; i < fragment.length; i++) {
      const ch = fragment[i] as string;
      const at = this.offset + i;

      if (this.closedAt >= 0) {
        if (this.trailingAt === -1 && !WHITESPACE.has(ch)) this.trailingAt = at;
        continue;
      }

      if (this.mode === 'pending') {
        if (WHITESPACE.has(ch)) continue;
        if (ch === '{' || ch === '[') {
          this.mode = 'container';
          this.depth = 1;
        } else if (ch === '"') {
          this.mode = 'string';
          this.inString = true;
        } else {
          this.mode = 'bare';
        }
        continue;
      }

      // A bare token, and text that has already gone structurally wrong, both
      // need the whole buffer in hand to judge, so they are handed to the full
      // scan at seal time instead of being guessed at mid stream.
      if (this.mode === 'bare') continue;

      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (ch === '\\') this.escaped = true;
        else if (ch === '"') {
          this.inString = false;
          if (this.mode === 'string') this.closedAt = at + 1;
        }
        continue;
      }

      if (ch === '"') this.inString = true;
      else if (ch === '{' || ch === '[') this.depth++;
      else if (ch === '}' || ch === ']') {
        this.depth--;
        if (this.depth === 0) this.closedAt = at + 1;
        else if (this.depth < 0) this.mode = 'bare';
      }
    }
    this.offset += fragment.length;
  }

  /** True when the first value has closed. */
  get complete(): boolean {
    return this.closedAt >= 0;
  }

  /** Offset just past the first value, or -1. */
  get end(): number {
    return this.closedAt;
  }

  /** Offset of the first non whitespace character after the first value, or -1. */
  get trailing(): number {
    return this.trailingAt;
  }

  /** The scan result for a finished buffer, matching `scanFirstValue`. */
  verdict(text: string): ValueScan {
    if (this.mode === 'bare') return scanFirstValue(text);
    if (this.mode === 'pending') return { complete: false, end: -1, trailing: -1, empty: true };
    return { complete: this.closedAt >= 0, end: this.closedAt, trailing: this.trailingAt, empty: false };
  }
}
