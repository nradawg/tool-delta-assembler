/**
 * Every failure in this module is a refusal to guess. The messages are long on
 * purpose: by the time an assembly failure is read, the stream that produced it
 * is gone, so the message has to carry the evidence with it.
 */
export class ToolDeltaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** A delta whose shape cannot be read at all. */
export class InvalidDeltaError extends ToolDeltaError {
  readonly ordinal: number;
  readonly field: string;

  constructor(ordinal: number, field: string, detail: string) {
    super(
      `Delta ${ordinal} has an unusable "${field}": ${detail}. A delta whose shape ` +
        `cannot be read cannot be attributed to a tool call, and attributing it anyway ` +
        `would risk appending one call's arguments to another call's buffer. Fix the ` +
        `code that produces this delta, or drop the delta before pushing it.`,
    );
    this.ordinal = ordinal;
    this.field = field;
  }
}

/**
 * A delta that could belong to more than one call, or to none. This is the error
 * that fires when a provider reuses an index without any accompanying evidence
 * of a new call, which is exactly the case an index keyed accumulator gets wrong.
 */
export class AmbiguousDeltaError extends ToolDeltaError {
  readonly ordinal: number;

  constructor(ordinal: number, reason: string, remedy: string) {
    super(
      `Delta ${ordinal} cannot be attributed to exactly one tool call: ${reason}. ` +
        `Guessing here has two outcomes and both are silent: the fragment is appended ` +
        `to a call it does not belong to, producing one call with impossible arguments ` +
        `and one call that never runs, or the fragment is dropped and the call it ` +
        `belonged to is truncated. ${remedy}`,
    );
    this.ordinal = ordinal;
  }
}

/**
 * The argument buffer of one call holds more than one complete JSON value. This
 * is proof after the fact that two calls were merged, and it is the last line of
 * defence for providers that restart index numbering with no id and no name to
 * mark the boundary.
 */
export class FusedArgumentsError extends ToolDeltaError {
  readonly slot: number;
  readonly toolName: string;
  readonly boundary: number;
  readonly first: string;
  readonly rest: string;
  readonly ordinal: number | null;

  constructor(
    slot: number,
    toolName: string,
    boundary: number,
    first: string,
    rest: string,
    ordinal: number | null,
  ) {
    const where = ordinal === null ? 'by the end of the response' : `at delta ${ordinal}`;
    super(
      `Tool call ${slot} (name "${toolName}") had accumulated two complete JSON values ` +
        `${where}, where there should be one. The first value ends at offset ${boundary} ` +
        `and more text follows: ${preview(first)} then ${preview(rest)}. That means the ` +
        `fragments of two separate calls landed in one buffer. Nothing downstream would ` +
        `report this: a tolerant reader returns the first value, so one tool runs with ` +
        `entirely plausible arguments and the other silently never runs at all. The ` +
        `provider restarted its index numbering without sending a new id or a new name ` +
        `to mark the boundary, so the two calls cannot be separated after the fact. ` +
        `Forward the provider id on every delta, or push each batch into its own ` +
        `assembler so the boundary is explicit.`,
    );
    this.slot = slot;
    this.toolName = toolName;
    this.boundary = boundary;
    this.first = first;
    this.rest = rest;
    this.ordinal = ordinal;
  }
}

/** A call that the stream never finished describing. */
export class IncompleteToolCallError extends ToolDeltaError {
  readonly slot: number;
  readonly kind: 'missing-name' | 'unterminated-arguments';

  constructor(
    slot: number,
    kind: 'missing-name' | 'unterminated-arguments',
    detail: { index: number | null; fragments: number; toolName: string; length: number },
  ) {
    const where = detail.index === null ? 'with no reported index' : `at index ${detail.index}`;
    const message =
      kind === 'missing-name'
        ? `Tool call ${slot} ${where} received ${detail.fragments} delta(s) but never ` +
          `received a name. A call cannot be dispatched without one, and inventing a ` +
          `name would run the wrong tool. Most providers send the name exactly once, on ` +
          `the first delta of the call, so check that the first delta is being forwarded ` +
          `and not filtered out as empty.`
        : `Tool call ${slot} (name "${detail.toolName}") ended with unterminated JSON ` +
          `arguments after ${detail.length} characters. The stream stopped before the ` +
          `value closed, so what is here is a prefix of the arguments rather than the ` +
          `arguments. Treat the response as truncated and retry it, because completing ` +
          `the text locally would invent argument values the model never produced.`;
    super(message);
    this.slot = slot;
    this.kind = kind;
  }
}

/** A single complete value that still does not parse, which means the model emitted bad JSON. */
export class MalformedArgumentsError extends ToolDeltaError {
  readonly slot: number;
  readonly toolName: string;
  readonly text: string;

  constructor(slot: number, toolName: string, text: string, cause: string) {
    super(
      `Tool call ${slot} (name "${toolName}") has arguments that do not parse as JSON: ` +
        `${cause}. The text is balanced and holds exactly one value, so this is not two ` +
        `calls fused together, which means the model itself emitted invalid JSON. ` +
        `Retrying the request is the appropriate response; repairing the text here ` +
        `would substitute a guess for an argument the caller is about to act on. The ` +
        `raw text is ${preview(text)}.`,
    );
    this.slot = slot;
    this.toolName = toolName;
    this.text = text;
  }
}

/** Calling into an assembler that has already produced its result. */
export class AssemblerClosedError extends ToolDeltaError {
  constructor(method: string) {
    super(
      `This assembler already produced its result, so ${method} cannot run. An ` +
        `assembler models one response and sealing it parses every argument buffer, so ` +
        `later deltas would be assembled against calls that were already handed to the ` +
        `caller. Construct a new ToolCallAssembler for the next response, or call ` +
        `reset() to reuse this one.`,
    );
  }
}

function preview(text: string): string {
  const limit = 80;
  if (text.length <= limit) return JSON.stringify(text);
  return `${JSON.stringify(text.slice(0, limit))} (truncated, ${text.length} characters total)`;
}
