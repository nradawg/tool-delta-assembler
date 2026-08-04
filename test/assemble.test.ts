import { describe, expect, it } from 'vitest';
import {
  AmbiguousDeltaError,
  AssemblerClosedError,
  FusedArgumentsError,
  IncompleteToolCallError,
  InvalidDeltaError,
  MalformedArgumentsError,
  ToolCallAssembler,
  assembleToolCalls,
  type ToolCallDelta,
} from '../src/index.js';

/** The accumulator everyone writes first. Keyed by index, concatenating in arrival order. */
function naiveByIndex(deltas: ToolCallDelta[]): { name: string; args: string }[] {
  const calls = new Map<number, { name: string; args: string }>();
  for (const d of deltas) {
    const key = d.index ?? 0;
    const entry = calls.get(key) ?? { name: '', args: '' };
    if (d.function?.name) entry.name = d.function.name;
    entry.args += d.function?.arguments ?? '';
    calls.set(key, entry);
  }
  return [...calls.values()];
}

/** The mirror mistake. Keyed by id, which is present only on a call's first delta. */
function naiveById(deltas: ToolCallDelta[]): Map<string, { name: string; args: string }> {
  const calls = new Map<string, { name: string; args: string }>();
  for (const d of deltas) {
    const key = d.id ?? '';
    const entry = calls.get(key) ?? { name: '', args: '' };
    if (d.function?.name) entry.name = d.function.name;
    entry.args += d.function?.arguments ?? '';
    calls.set(key, entry);
  }
  return calls;
}

/** What a tolerant partial JSON reader does: take the first balanced object. */
function firstBalancedObject(text: string): unknown {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return JSON.parse(text.slice(0, i + 1));
  }
  return undefined;
}

function fragment(index: number, args: string): ToolCallDelta {
  return { index, function: { arguments: args } };
}

function open(index: number, id: string | null, name: string): ToolCallDelta {
  return { index, id, type: 'function', function: { name, arguments: '' } };
}

describe('straightforward assembly', () => {
  it('rebuilds one call from a name delta and argument fragments', () => {
    const calls = assembleToolCalls([
      open(0, 'call_a', 'get_weather'),
      fragment(0, '{"city":'),
      fragment(0, '"Oslo"'),
      fragment(0, '}'),
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe('get_weather');
    expect(calls[0]?.id).toBe('call_a');
    expect(calls[0]?.arguments).toBe('{"city":"Oslo"}');
    expect(calls[0]?.parsedArguments).toEqual({ city: 'Oslo' });
  });

  it('keeps two calls apart when their fragments interleave', () => {
    const calls = assembleToolCalls([
      open(0, 'call_a', 'book_flight'),
      open(1, 'call_b', 'book_hotel'),
      fragment(0, '{"to":'),
      fragment(1, '{"city":'),
      fragment(0, '"Lima"}'),
      fragment(1, '"Lima"}'),
    ]);
    expect(calls.map((c) => c.name)).toEqual(['book_flight', 'book_hotel']);
    expect(calls[0]?.parsedArguments).toEqual({ to: 'Lima' });
    expect(calls[1]?.parsedArguments).toEqual({ city: 'Lima' });
  });

  it('reassembles a tool name that arrives in fragments', () => {
    const calls = assembleToolCalls([
      { index: 0, id: 'call_a', function: { name: 'get_' } },
      { index: 0, function: { name: 'weather' } },
      fragment(0, '{"c":1}'),
    ]);
    expect(calls[0]?.name).toBe('get_weather');
  });

  it('accepts a dialect that repeats the whole name on every delta', () => {
    const calls = assembleToolCalls([
      { index: 0, id: 'call_a', function: { name: 'go', arguments: '{"a"' } },
      { index: 0, function: { name: 'go', arguments: ':1}' } },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.name).toBe('go');
    expect(calls[0]?.parsedArguments).toEqual({ a: 1 });
  });

  it('reads the flat shape as well as the nested one', () => {
    const calls = assembleToolCalls([
      { index: 0, id: 'call_a', name: 'ping', arguments: '{"n":' },
      { index: 0, arguments: '1}' },
    ]);
    expect(calls[0]?.name).toBe('ping');
    expect(calls[0]?.parsedArguments).toEqual({ n: 1 });
  });

  it('normalizes a call that received no argument bytes to an empty object', () => {
    const calls = assembleToolCalls([open(0, 'call_a', 'now')]);
    expect(calls[0]?.arguments).toBe('{}');
    expect(calls[0]?.parsedArguments).toEqual({});
  });

  it('treats whitespace only arguments the same way', () => {
    const calls = assembleToolCalls([open(0, 'call_a', 'now'), fragment(0, '  \n ')]);
    expect(calls[0]?.arguments).toBe('{}');
  });

  it('ignores keepalive deltas that carry nothing', () => {
    const calls = assembleToolCalls([
      { index: 0 },
      open(0, 'call_a', 'now'),
      { index: 0, function: {} },
      fragment(0, '{"x":1}'),
      {},
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.parsedArguments).toEqual({ x: 1 });
  });

  it('reports index, slot, batch and fragment count', () => {
    const calls = assembleToolCalls([
      open(0, 'call_a', 'a'),
      open(1, 'call_b', 'b'),
      fragment(1, '{}'),
      fragment(0, '{}'),
    ]);
    expect(calls[0]).toMatchObject({ index: 0, slot: 0, batch: 0, fragments: 2 });
    expect(calls[1]).toMatchObject({ index: 1, slot: 1, batch: 0, fragments: 2 });
  });

  it('leaves id null when the provider never sends one', () => {
    const calls = assembleToolCalls([
      { index: 0, function: { name: 'a', arguments: '{"x"' } },
      fragment(0, ':1}'),
    ]);
    expect(calls[0]?.id).toBeNull();
  });

  it('adopts an id that arrives after the name but before any arguments', () => {
    const calls = assembleToolCalls([
      { index: 0, function: { name: 'a' } },
      { index: 0, id: 'call_late' },
      fragment(0, '{"x":1}'),
    ]);
    expect(calls[0]?.id).toBe('call_late');
    expect(calls).toHaveLength(1);
  });

  it('reassembles arguments split one character at a time', () => {
    const payload = JSON.stringify({ items: Array.from({ length: 40 }, (_, i) => `row-${i}`) });
    const deltas: ToolCallDelta[] = [open(0, 'call_a', 'bulk')];
    for (const ch of payload) deltas.push(fragment(0, ch));
    const calls = assembleToolCalls(deltas);
    expect(calls[0]?.arguments).toBe(payload);
    expect(calls[0]?.fragments).toBe(payload.length + 1);
  });
});

describe('the index is a position, not an identity', () => {
  const restartWithIds: ToolCallDelta[] = [
    open(0, 'call_1', 'set_temperature'),
    fragment(0, '{"room":"kitchen","celsius":21}'),
    open(0, 'call_2', 'set_temperature'),
    fragment(0, '{"room":"study","celsius":18}'),
  ];

  it('the naive index keyed accumulator fuses the two calls', () => {
    const fused = naiveByIndex(restartWithIds);
    expect(fused).toHaveLength(1);
    expect(fused[0]?.args).toBe('{"room":"kitchen","celsius":21}{"room":"study","celsius":18}');
  });

  it('and a tolerant reader then returns only the first of them', () => {
    const fused = naiveByIndex(restartWithIds);
    expect(firstBalancedObject(fused[0]?.args ?? '')).toEqual({ room: 'kitchen', celsius: 21 });
  });

  it('a differing id at the same index opens a second call', () => {
    const calls = assembleToolCalls(restartWithIds);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.parsedArguments).toEqual({ room: 'kitchen', celsius: 21 });
    expect(calls[1]?.parsedArguments).toEqual({ room: 'study', celsius: 18 });
    expect(calls.map((c) => c.id)).toEqual(['call_1', 'call_2']);
  });

  it('marks the restarted call as a new batch', () => {
    const calls = assembleToolCalls(restartWithIds);
    expect(calls.map((c) => c.batch)).toEqual([0, 1]);
    expect(calls.map((c) => c.index)).toEqual([0, 0]);
  });

  it('a name at an index whose arguments already closed opens a second call', () => {
    const calls = assembleToolCalls([
      { index: 0, function: { name: 'send', arguments: '{"to":"a"}' } },
      { index: 0, function: { name: 'send', arguments: '{"to":"b"}' } },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.parsedArguments).toEqual({ to: 'a' });
    expect(calls[1]?.parsedArguments).toEqual({ to: 'b' });
  });

  it('separates a restart marked only by different names', () => {
    const calls = assembleToolCalls([
      { index: 0, function: { name: 'first', arguments: '{"a":1' } },
      { index: 0, function: { arguments: '}' } },
      { index: 0, function: { name: 'second', arguments: '{"b":2}' } },
    ]);
    expect(calls.map((c) => c.name)).toEqual(['first', 'second']);
    expect(calls[1]?.parsedArguments).toEqual({ b: 2 });
  });

  it('retires every open call when the numbering restarts', () => {
    const calls = assembleToolCalls([
      open(0, 'call_1', 'a'),
      open(1, 'call_2', 'b'),
      fragment(0, '{}'),
      fragment(1, '{}'),
      open(0, 'call_3', 'c'),
      open(1, 'call_4', 'd'),
      fragment(0, '{}'),
      fragment(1, '{}'),
    ]);
    expect(calls.map((c) => c.name)).toEqual(['a', 'b', 'c', 'd']);
    expect(calls.map((c) => c.batch)).toEqual([0, 0, 1, 1]);
  });

  it('refuses a bare fragment aimed at an index that was already reused', () => {
    const assembler = new ToolCallAssembler();
    assembler.pushMany([open(0, 'call_1', 'a'), open(1, 'call_2', 'b'), open(0, 'call_3', 'c')]);
    expect(() => assembler.push(fragment(1, '{"x":1}'))).toThrow(AmbiguousDeltaError);
  });

  it('names both candidate calls when it refuses', () => {
    const assembler = new ToolCallAssembler();
    assembler.pushMany([open(0, 'call_1', 'alpha'), open(1, 'call_2', 'beta'), open(0, 'call_3', 'c')]);
    try {
      assembler.push(fragment(1, '{"x":1}'));
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain('beta');
      expect((error as Error).message).toContain('already reused');
    }
  });

  it('still routes a late fragment that carries its id', () => {
    const calls = assembleToolCalls([
      open(0, 'call_1', 'a'),
      open(0, 'call_2', 'b'),
      { id: 'call_1', function: { arguments: '{"late":true}' } },
      fragment(0, '{"fresh":true}'),
    ]);
    expect(calls[0]?.parsedArguments).toEqual({ late: true });
    expect(calls[1]?.parsedArguments).toEqual({ fresh: true });
  });
});

describe('the fused buffer backstop', () => {
  const unmarkedRestart: ToolCallDelta[] = [
    open(0, null, 'book_room'),
    fragment(0, '{"city":"Paris","nights":2}'),
    fragment(0, '{"city":"Tokyo","nights":9}'),
  ];

  it('refuses a second value in one argument buffer', () => {
    expect(() => assembleToolCalls(unmarkedRestart)).toThrow(FusedArgumentsError);
  });

  it('fails on the delta that introduced the boundary, not at the end', () => {
    const assembler = new ToolCallAssembler();
    assembler.push(unmarkedRestart[0] as ToolCallDelta);
    assembler.push(unmarkedRestart[1] as ToolCallDelta);
    expect(() => assembler.push(unmarkedRestart[2] as ToolCallDelta)).toThrow(FusedArgumentsError);
  });

  it('reports the boundary offset and both values', () => {
    try {
      assembleToolCalls(unmarkedRestart);
      expect.unreachable();
    } catch (error) {
      const fused = error as FusedArgumentsError;
      expect(fused.boundary).toBe(27);
      expect(JSON.parse(fused.first)).toEqual({ city: 'Paris', nights: 2 });
      expect(JSON.parse(fused.rest)).toEqual({ city: 'Tokyo', nights: 9 });
      expect(fused.message).toContain('silently never runs at all');
    }
  });

  it('catches two values delivered inside a single delta', () => {
    expect(() =>
      assembleToolCalls([{ index: 0, function: { name: 'a', arguments: '{"x":1}{"y":2}' } }]),
    ).toThrow(FusedArgumentsError);
  });

  it('catches a second value that arrives after the whole response was buffered', () => {
    expect(() =>
      assembleToolCalls([
        open(0, null, 'a'),
        fragment(0, '{"x":1} '),
        fragment(0, '['),
        fragment(0, '1]'),
      ]),
    ).toThrow(FusedArgumentsError);
  });

  it('does not mistake braces inside a string for a value boundary', () => {
    const calls = assembleToolCalls([
      open(0, 'call_a', 'grep'),
      fragment(0, '{"pattern":"}{","limit"'),
      fragment(0, ':2}'),
    ]);
    expect(calls[0]?.parsedArguments).toEqual({ pattern: '}{', limit: 2 });
  });

  it('does not mistake an escaped quote for the end of a string', () => {
    const args = JSON.stringify({ quote: 'she said "hi"', path: 'C:\\tmp' });
    const calls = assembleToolCalls([open(0, 'call_a', 'write'), fragment(0, args)]);
    expect(calls[0]?.parsedArguments).toEqual({ quote: 'she said "hi"', path: 'C:\\tmp' });
  });

  it('handles nested objects and arrays without splitting them', () => {
    const args = JSON.stringify({ filter: { any: [{ eq: 1 }, { eq: 2 }] }, page: { size: 10 } });
    const deltas: ToolCallDelta[] = [open(0, 'call_a', 'query')];
    for (let i = 0; i < args.length; i += 7) deltas.push(fragment(0, args.slice(i, i + 7)));
    expect(assembleToolCalls(deltas)[0]?.arguments).toBe(args);
  });
});

describe('an id is an identity, and it arrives once', () => {
  const idOnFirstDeltaOnly: ToolCallDelta[] = [
    open(0, 'call_1', 'search'),
    open(1, 'call_2', 'summarize'),
    fragment(0, '{"q":"kelp"}'),
    fragment(1, '{"n":3}'),
  ];

  it('the naive id keyed accumulator drops every later fragment into one empty bucket', () => {
    const byId = naiveById(idOnFirstDeltaOnly);
    expect(byId.get('call_1')?.args).toBe('');
    expect(byId.get('call_2')?.args).toBe('');
    expect(byId.get('')?.args).toBe('{"q":"kelp"}{"n":3}');
  });

  it('the assembler routes those fragments by index and keeps both calls', () => {
    const calls = assembleToolCalls(idOnFirstDeltaOnly);
    expect(calls[0]?.parsedArguments).toEqual({ q: 'kelp' });
    expect(calls[1]?.parsedArguments).toEqual({ n: 3 });
  });

  it('treats an empty id as no id at all', () => {
    const calls = assembleToolCalls([
      { index: 0, id: 'call_1', function: { name: 'a' } },
      { index: 1, id: '', function: { name: 'b' } },
      fragment(0, '{"x":1}'),
      fragment(1, '{"y":2}'),
    ]);
    expect(calls[1]?.id).toBeNull();
    expect(calls[1]?.parsedArguments).toEqual({ y: 2 });
  });

  it('refuses a delta whose id and index disagree', () => {
    expect(() =>
      assembleToolCalls([
        { index: 0, id: 'call_1', function: { name: 'a', arguments: '{"x"' } },
        { index: 1, id: 'call_1', function: { arguments: ':1}' } },
      ]),
    ).toThrow(AmbiguousDeltaError);
  });

  it('accepts a delta that carries its id and index on every fragment', () => {
    const calls = assembleToolCalls([
      { index: 0, id: 'call_1', function: { name: 'a', arguments: '{"x"' } },
      { index: 0, id: 'call_1', function: { arguments: ':1}' } },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.parsedArguments).toEqual({ x: 1 });
  });

  it('opens a new call when an id appears after arguments began on an id less call', () => {
    const calls = assembleToolCalls([
      { index: 0, function: { name: 'a', arguments: '{"x":1}' } },
      { index: 0, id: 'call_2', function: { name: 'b', arguments: '{"y":2}' } },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.id).toBe('call_2');
  });
});

describe('dialects that report no index', () => {
  it('assembles one whole call per delta', () => {
    const calls = assembleToolCalls([
      { id: 'call_1', function: { name: 'a', arguments: '{"x":1}' } },
      { id: 'call_2', function: { name: 'b', arguments: '{"y":2}' } },
    ]);
    expect(calls.map((c) => c.name)).toEqual(['a', 'b']);
    expect(calls.map((c) => c.index)).toEqual([null, null]);
  });

  it('continues the only open call with a bare fragment', () => {
    const calls = assembleToolCalls([
      { id: 'call_1', function: { name: 'a', arguments: '{"x"' } },
      { function: { arguments: ':1}' } },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.parsedArguments).toEqual({ x: 1 });
  });

  it('refuses a bare fragment when no call is open', () => {
    expect(() => assembleToolCalls([{ function: { arguments: '{"x":1}' } }])).toThrow(
      AmbiguousDeltaError,
    );
  });

  it('refuses a bare fragment when several calls are open', () => {
    expect(() =>
      assembleToolCalls([
        { id: 'call_1', function: { name: 'a' } },
        { id: 'call_2', function: { name: 'b' } },
        { function: { arguments: '{"x":1}' } },
      ]),
    ).toThrow(AmbiguousDeltaError);
  });

  it('records an index that only shows up on a later fragment', () => {
    const calls = assembleToolCalls([
      { id: 'call_1', function: { name: 'a' } },
      { index: 4, id: 'call_1', function: { arguments: '{"x":1}' } },
    ]);
    expect(calls[0]?.index).toBe(4);
  });
});

describe('arguments delivered as an object', () => {
  it('serializes and parses them', () => {
    const calls = assembleToolCalls([{ index: 0, name: 'a', arguments: { city: 'Rome', n: 2 } }]);
    expect(calls[0]?.arguments).toBe('{"city":"Rome","n":2}');
    expect(calls[0]?.parsedArguments).toEqual({ city: 'Rome', n: 2 });
  });

  it('opens a second call rather than assigning one object over another', () => {
    const calls = assembleToolCalls([
      { index: 0, name: 'heat', arguments: { room: 'kitchen' } },
      { index: 0, name: 'heat', arguments: { room: 'study' } },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.parsedArguments).toEqual({ room: 'kitchen' });
    expect(calls[1]?.parsedArguments).toEqual({ room: 'study' });
  });

  it('refuses to append text to arguments that arrived as an object', () => {
    expect(() =>
      assembleToolCalls([
        { index: 0, name: 'a', arguments: { x: 1 } },
        { index: 0, arguments: ',"y":2}' },
      ]),
    ).toThrow(AmbiguousDeltaError);
  });

  it('rejects an array of arguments', () => {
    expect(() =>
      assembleToolCalls([{ index: 0, name: 'a', arguments: [1, 2] as unknown as string }]),
    ).toThrow(InvalidDeltaError);
  });
});

describe('calls the stream never finished describing', () => {
  it('refuses a call that never received a name', () => {
    try {
      assembleToolCalls([fragment(0, '{"x":1}')]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(IncompleteToolCallError);
      expect((error as IncompleteToolCallError).kind).toBe('missing-name');
    }
  });

  it('refuses arguments that were cut off mid value', () => {
    try {
      assembleToolCalls([open(0, 'call_a', 'a'), fragment(0, '{"city":"Ber')]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(IncompleteToolCallError);
      expect((error as IncompleteToolCallError).kind).toBe('unterminated-arguments');
    }
  });

  it('says to retry rather than to repair', () => {
    try {
      assembleToolCalls([open(0, 'call_a', 'a'), fragment(0, '{"n":1')]);
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain('retry');
    }
  });

  it('blames the model when a single complete value does not parse', () => {
    try {
      assembleToolCalls([open(0, 'call_a', 'a'), fragment(0, '{"x":}')]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MalformedArgumentsError);
      expect((error as Error).message).toContain('not two');
    }
  });

  it('distinguishes stray punctuation from a second call', () => {
    try {
      assembleToolCalls([open(0, 'call_a', 'a'), fragment(0, '{"x":1}}')]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MalformedArgumentsError);
      expect(error).not.toBeInstanceOf(FusedArgumentsError);
    }
  });

  it('parses a bare top level literal', () => {
    const calls = assembleToolCalls([open(0, 'call_a', 'a'), fragment(0, 'true')]);
    expect(calls[0]?.parsedArguments).toBe(true);
  });

  it('rejects argument text that is not JSON at all', () => {
    expect(() => assembleToolCalls([open(0, 'call_a', 'a'), fragment(0, 'nope')])).toThrow(
      MalformedArgumentsError,
    );
  });
});

describe('delta shapes that cannot be read', () => {
  const cases: [string, unknown][] = [
    ['a negative index', { index: -1, name: 'a' }],
    ['a fractional index', { index: 1.5, name: 'a' }],
    ['a string index', { index: '0', name: 'a' }],
    ['a numeric id', { index: 0, id: 7, name: 'a' }],
    ['a numeric name', { index: 0, name: 42 }],
    ['numeric arguments', { index: 0, name: 'a', arguments: 9 }],
    ['a function that is an array', { index: 0, function: ['a'] }],
    ['a delta that is not an object', 'nope'],
  ];

  for (const [label, delta] of cases) {
    it(`rejects ${label}`, () => {
      expect(() => assembleToolCalls([delta as ToolCallDelta])).toThrow(InvalidDeltaError);
    });
  }

  it('rejects a nested and a flat name that disagree', () => {
    expect(() =>
      assembleToolCalls([{ index: 0, name: 'a', function: { name: 'b' } }]),
    ).toThrow(InvalidDeltaError);
  });

  it('accepts a nested and a flat name that agree', () => {
    const calls = assembleToolCalls([
      { index: 0, name: 'a', function: { name: 'a', arguments: '{}' } },
    ]);
    expect(calls[0]?.name).toBe('a');
  });

  it('names the offending delta by its position in the stream', () => {
    try {
      assembleToolCalls([open(0, 'call_a', 'a'), fragment(0, '{}'), { index: -3 }]);
      expect.unreachable();
    } catch (error) {
      expect((error as InvalidDeltaError).ordinal).toBe(2);
      expect((error as Error).message).toContain('Delta 2');
    }
  });
});

describe('assembler lifecycle', () => {
  it('refuses a push after the result was taken', () => {
    const assembler = new ToolCallAssembler();
    assembler.push(open(0, 'call_a', 'a'));
    assembler.end();
    expect(() => assembler.push(fragment(0, '{}'))).toThrow(AssemblerClosedError);
  });

  it('refuses a second end', () => {
    const assembler = new ToolCallAssembler();
    assembler.push(open(0, 'call_a', 'a'));
    assembler.end();
    expect(() => assembler.end()).toThrow(AssemblerClosedError);
  });

  it('can be reused after reset', () => {
    const assembler = new ToolCallAssembler();
    assembler.pushMany([open(0, 'call_a', 'a'), fragment(0, '{"x":1}')]);
    expect(assembler.end()).toHaveLength(1);
    assembler.reset();
    assembler.pushMany([open(0, 'call_b', 'b'), fragment(0, '{"y":2}')]);
    const second = assembler.end();
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({ name: 'b', slot: 0, batch: 0 });
  });

  it('returns an empty list for a response with no tool calls', () => {
    expect(assembleToolCalls([])).toEqual([]);
  });

  it('separates two responses pushed into two assemblers', () => {
    const first = assembleToolCalls([open(0, null, 'a'), fragment(0, '{"x":1}')]);
    const second = assembleToolCalls([open(0, null, 'a'), fragment(0, '{"x":2}')]);
    expect(first[0]?.parsedArguments).toEqual({ x: 1 });
    expect(second[0]?.parsedArguments).toEqual({ x: 2 });
  });
});
