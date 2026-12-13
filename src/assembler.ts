import {
  AmbiguousDeltaError,
  AssemblerClosedError,
  FusedArgumentsError,
  IncompleteToolCallError,
  InvalidDeltaError,
  MalformedArgumentsError,
} from './errors.js';
import { ValueBoundaryScanner, beginsValue, isBlank } from './scan.js';
import type { AssembledToolCall, PendingToolCall, ToolCallDelta } from './types.js';

interface Slot {
  slot: number;
  /** Bucket used for index routing. Inferred when the provider reports no index. */
  key: number;
  index: number | null;
  batch: number;
  id: string | null;
  name: string;
  args: string;
  scanner: ValueBoundaryScanner;
  sawArguments: boolean;
  argumentsWereObject: boolean;
  fragments: number;
}

interface Normalized {
  index: number | null;
  id: string | null;
  name: string | null;
  text: string | null;
  object: Record<string, unknown> | null;
}

const REMEDY =
  'Forward the provider index and id on every delta, or push each batch into its ' +
  'own assembler so the boundary between calls is explicit rather than inferred.';

/**
 * Rebuilds whole tool calls from the deltas that describe them.
 *
 * The routing rule is the entire point of this class. An index is a position in
 * the current batch, not an identity, and an id is an identity that is usually
 * sent once. Keying on either alone loses calls silently, so both are used, an id
 * outranks an index whenever it is present, and anything neither can settle is
 * refused instead of guessed.
 */
export class ToolCallAssembler {
  private slots: Slot[] = [];
  private openByKey = new Map<number, Slot>();
  private retiredByKey = new Map<number, Slot>();
  private byId = new Map<string, Slot>();
  private batch = 0;
  private ordinal = 0;
  private ended = false;

  /** Feed one provider delta. */
  push(delta: ToolCallDelta): void {
    if (this.ended) throw new AssemblerClosedError('push');
    const ordinal = this.ordinal++;
    const d = normalize(delta, ordinal);
    // A delta with no id, no name and no arguments carries nothing. Providers
    // emit these as keepalives, and opening a slot for one would invent a call.
    if (d === null) return;
    this.apply(this.resolve(d, ordinal), d, ordinal);
  }

  /** Feed many deltas in arrival order. */
  pushMany(deltas: Iterable<ToolCallDelta>): void {
    for (const delta of deltas) this.push(delta);
  }

  /** Seal every call and return them in the order the provider opened them. */
  end(): AssembledToolCall[] {
    if (this.ended) throw new AssemblerClosedError('end');
    this.ended = true;
    return this.slots.map(seal);
  }

  /**
   * Every call seen so far, complete or not, without sealing anything. Nothing
   * is parsed and nothing is completed: `arguments` is the text received up to
   * now, and `complete` says only that it has closed as one JSON value. That is
   * enough to show a call while it streams, or to notice that a call is ready
   * before the response has finished, and it stays callable after `end()`.
   *
   * An empty buffer is never reported complete. Providers open a call with an
   * empty argument fragment before the real text, so emptiness partway through
   * says nothing, and only `end()` can read it as a call with no arguments.
   */
  snapshot(): PendingToolCall[] {
    return this.slots.map((s) => ({
      id: s.id,
      name: s.name,
      arguments: s.args,
      complete: s.name !== '' && s.scanner.complete,
      index: s.index,
      slot: s.slot,
      batch: s.batch,
      fragments: s.fragments,
    }));
  }

  /** Drop all state so the instance can assemble another response. */
  reset(): void {
    this.slots = [];
    this.openByKey.clear();
    this.retiredByKey.clear();
    this.byId.clear();
    this.batch = 0;
    this.ordinal = 0;
    this.ended = false;
  }

  private resolve(d: Normalized, ordinal: number): Slot {
    // An id is the only field on the wire that is an identity rather than a
    // position, so a known id settles the question before anything else is
    // considered. This is what keeps interleaved streams correct.
    if (d.id !== null) {
      const known = this.byId.get(d.id);
      if (known) {
        if (d.index !== null && known.index !== null && d.index !== known.index) {
          throw new AmbiguousDeltaError(
            ordinal,
            `its id "${d.id}" is already bound to the call at index ${known.index} but the ` +
              `delta reports index ${d.index}, so the id and the index disagree about which ` +
              `call this is`,
            REMEDY,
          );
        }
        if (known.index === null) known.index = d.index;
        return known;
      }
    }

    const key = d.index !== null ? d.index : this.inferKey(d, ordinal);
    const open = this.openByKey.get(key);

    if (open === undefined) {
      const retired = this.retiredByKey.get(key);
      if (retired !== undefined && d.id === null && d.name === null) {
        throw new AmbiguousDeltaError(
          ordinal,
          `it carries only argument text for index ${key}, and that index was already reused ` +
            `once in this response, so the fragment could continue the earlier call (slot ` +
            `${retired.slot}, name "${retired.name}") or begin a new one, and nothing in the ` +
            `delta says which`,
          REMEDY,
        );
      }
      return this.openSlot(key, d);
    }

    if (this.startsNewCall(open, d)) return this.openSlot(key, d);

    if (d.text !== null && open.argumentsWereObject) {
      throw new AmbiguousDeltaError(
        ordinal,
        `it appends argument text to the call at index ${key} (slot ${open.slot}), whose ` +
          `arguments already arrived as one complete object`,
        REMEDY,
      );
    }

    if (d.id !== null && open.id === null) {
      open.id = d.id;
      this.byId.set(d.id, open);
    }
    return open;
  }

  /**
   * Evidence that a delta opens a new call rather than continuing the open one at
   * the same index. Every rule here is something a provider only does at a call
   * boundary, and the order matters: proof first, weaker signals last.
   */
  private startsNewCall(open: Slot, d: Normalized): boolean {
    // Two different ids at one index is the unambiguous restart, since the id is
    // sent on the first delta of a call and a second id means a second call.
    if (d.id !== null && open.id !== null && d.id !== open.id) return true;

    // An id appearing after argument text began cannot belong to a call whose own
    // first delta carried no id.
    if (d.id !== null && open.id === null && open.sawArguments) return true;

    if (d.name !== null) {
      // The open call's arguments are already a complete JSON value, so it has
      // nothing left to receive. Any name here starts a new call, including a
      // second call to the same tool, which is the case with no other mark on it.
      if (open.scanner.complete) return true;
      // Names arrive before arguments for a given call in every dialect this
      // targets, so a different name after arguments began is a new call.
      if (open.sawArguments && d.name !== open.name) return true;
    }

    // Arguments delivered whole, as an object, replace rather than extend. A slot
    // already holding argument content cannot absorb a second object without
    // Object.assign quietly dropping one of the two calls' values.
    if (d.object !== null && (open.sawArguments || open.args.length > 0)) return true;

    return false;
  }

  private inferKey(d: Normalized, ordinal: number): number {
    if (d.id !== null || d.name !== null) {
      let next = 0;
      for (const s of this.slots) if (s.key >= next) next = s.key + 1;
      return next;
    }
    // Argument text with no index and no id can only be attributed when exactly
    // one call is open. With none there is nothing to continue, and with several
    // any choice is a coin flip producing one impossible call and one truncated one.
    if (this.openByKey.size === 1) {
      const [only] = this.openByKey.values();
      return (only as Slot).key;
    }
    throw new AmbiguousDeltaError(
      ordinal,
      this.openByKey.size === 0
        ? 'it carries only argument text, reports no index and no id, and no tool call is ' +
            'open to receive it'
        : `it carries only argument text, reports no index and no id, and ${this.openByKey.size} ` +
            'tool calls are open at once',
      REMEDY,
    );
  }

  private openSlot(key: number, d: Normalized): Slot {
    if (this.openByKey.has(key)) {
      // Reusing an index that is still open means the provider restarted its
      // numbering. Every open call belongs to the previous generation, because
      // their indexes are about to be reused too, so they are retired together
      // rather than left as targets for fragments from the new batch.
      this.batch++;
      for (const [k, s] of this.openByKey) this.retiredByKey.set(k, s);
      this.openByKey.clear();
    }

    const slot: Slot = {
      slot: this.slots.length,
      key,
      index: d.index,
      batch: this.batch,
      id: d.id,
      name: '',
      args: '',
      scanner: new ValueBoundaryScanner(),
      sawArguments: false,
      argumentsWereObject: false,
      fragments: 0,
    };
    this.slots.push(slot);
    this.openByKey.set(key, slot);
    if (d.id !== null) this.byId.set(d.id, slot);
    return slot;
  }

  private apply(slot: Slot, d: Normalized, ordinal: number): void {
    slot.fragments++;

    if (d.name !== null) {
      // A name equal to what is already there comes from a dialect that repeats
      // the full name on every delta. A different name once arguments began was
      // already routed to a new slot.
      if (slot.name === '') slot.name = d.name;
      else if (d.name !== slot.name && !slot.sawArguments) slot.name += d.name;
    }

    if (d.object !== null) {
      slot.args = JSON.stringify(d.object);
      slot.scanner.push(slot.args);
      slot.argumentsWereObject = true;
      slot.sawArguments = true;
      return;
    }

    if (d.text !== null) {
      // An empty fragment still marks the transition into the arguments phase,
      // which is what later name deltas are judged against.
      slot.sawArguments = true;
      if (d.text.length === 0) return;
      slot.args += d.text;
      slot.scanner.push(d.text);
      this.checkFused(slot, ordinal);
    }
  }

  /**
   * Refuse the moment a second value appears rather than at the end. Failing on
   * the delta that introduced the boundary names the exact point where two calls
   * merged, and it fails before the rest of the response is buffered.
   */
  private checkFused(slot: Slot, ordinal: number): void {
    const { complete, end, trailing } = slot.scanner;
    if (!complete || trailing < 0) return;
    // Stray closing punctuation after a value is malformed JSON rather than a
    // second call, and it gets a different diagnosis at seal time.
    if (!beginsValue(slot.args[trailing] as string)) return;
    throw new FusedArgumentsError(
      slot.slot,
      slot.name,
      end,
      slot.args.slice(0, end),
      slot.args.slice(trailing),
      ordinal,
    );
  }
}

function seal(slot: Slot): AssembledToolCall {
  const detail = {
    index: slot.index,
    fragments: slot.fragments,
    toolName: slot.name,
    length: slot.args.length,
  };
  if (slot.name === '') throw new IncompleteToolCallError(slot.slot, 'missing-name', detail);

  const base = {
    id: slot.id,
    name: slot.name,
    index: slot.index,
    slot: slot.slot,
    batch: slot.batch,
    fragments: slot.fragments,
  };

  // No argument bytes at all is a call to a tool that takes none. That is not a
  // guess about missing data, it is the faithful reading of an empty buffer, and
  // it is the only normalization this module performs.
  if (isBlank(slot.args)) return { ...base, arguments: '{}', parsedArguments: {} };

  const verdict = slot.scanner.verdict(slot.args);
  if (!verdict.complete) {
    throw new IncompleteToolCallError(slot.slot, 'unterminated-arguments', detail);
  }

  if (verdict.trailing >= 0) {
    if (beginsValue(slot.args[verdict.trailing] as string)) {
      throw new FusedArgumentsError(
        slot.slot,
        slot.name,
        verdict.end,
        slot.args.slice(0, verdict.end),
        slot.args.slice(verdict.trailing),
        null,
      );
    }
    throw new MalformedArgumentsError(
      slot.slot,
      slot.name,
      slot.args,
      `text that does not begin a JSON value follows the end of the arguments at offset ${verdict.trailing}`,
    );
  }

  try {
    return { ...base, arguments: slot.args, parsedArguments: JSON.parse(slot.args) };
  } catch (error) {
    throw new MalformedArgumentsError(
      slot.slot,
      slot.name,
      slot.args,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function normalize(delta: ToolCallDelta, ordinal: number): Normalized | null {
  if (typeof delta !== 'object' || delta === null || Array.isArray(delta)) {
    throw new InvalidDeltaError(ordinal, 'delta', 'it is not an object');
  }

  const index = readIndex(delta.index, ordinal);
  const id = readId(delta.id, ordinal);
  const fn = delta.function;
  if (fn !== undefined && fn !== null && (typeof fn !== 'object' || Array.isArray(fn))) {
    throw new InvalidDeltaError(ordinal, 'function', 'it is neither an object nor absent');
  }

  const name = readName(fn?.name, delta.name, ordinal);
  const nested = fn === undefined || fn === null ? undefined : fn.arguments;
  const raw = nested !== undefined && nested !== null ? nested : delta.arguments;

  let text: string | null = null;
  let object: Record<string, unknown> | null = null;
  if (raw !== undefined && raw !== null) {
    if (typeof raw === 'string') text = raw;
    else if (typeof raw === 'object' && !Array.isArray(raw)) object = raw;
    else {
      throw new InvalidDeltaError(
        ordinal,
        'arguments',
        `it is ${Array.isArray(raw) ? 'an array' : typeof raw}, and tool arguments are either ` +
          'a JSON text fragment or one complete object',
      );
    }
  }

  if (id === null && name === null && text === null && object === null) return null;
  return { index, id, name, text, object };
}

function readIndex(value: number | null | undefined, ordinal: number): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new InvalidDeltaError(
      ordinal,
      'index',
      `it is ${JSON.stringify(value)}, and an index has to be a non negative integer`,
    );
  }
  return value;
}

function readId(value: string | null | undefined, ordinal: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new InvalidDeltaError(ordinal, 'id', `it is ${typeof value} rather than a string`);
  }
  // An empty id is not an identity, and treating it as one is the mirror of the
  // index bug: every fragment carrying id "" lands in the same bucket.
  return value === '' ? null : value;
}

function readName(
  nested: string | null | undefined,
  flat: string | null | undefined,
  ordinal: number,
): string | null {
  const a = nested === undefined || nested === null ? null : nested;
  const b = flat === undefined || flat === null ? null : flat;
  if (a !== null && typeof a !== 'string') {
    throw new InvalidDeltaError(ordinal, 'function.name', `it is ${typeof a} rather than a string`);
  }
  if (b !== null && typeof b !== 'string') {
    throw new InvalidDeltaError(ordinal, 'name', `it is ${typeof b} rather than a string`);
  }
  if (a !== null && b !== null && a !== b) {
    throw new InvalidDeltaError(
      ordinal,
      'name',
      `the nested name ${JSON.stringify(a)} and the flat name ${JSON.stringify(b)} disagree`,
    );
  }
  // Providers send an empty name on continuation deltas, and treating that as a
  // fragment would make every continuation look like the start of a new call.
  const name = a !== null ? a : b;
  return name === '' ? null : name;
}
