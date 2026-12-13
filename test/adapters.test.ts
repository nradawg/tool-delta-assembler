import { describe, expect, it } from 'vitest';
import {
  AmbiguousDeltaError,
  FusedArgumentsError,
  IncompleteToolCallError,
  ToolCallAssembler,
  assembleProviderEvents,
  assembleToolCallStream,
  assembleToolCalls,
  createAnthropicAdapter,
  createDeltaAdapter,
  fromOpenAIChatChunk,
  fromOpenAIResponsesEvent,
  toolCallDeltas,
  type ToolCallDelta,
} from '../src/index.js';

/** An Anthropic Messages stream: some text, then two tool calls. */
function anthropicStream(): unknown[] {
  return [
    { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'ping' },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Setting both.' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_01', name: 'set_temperature', input: {} },
    },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '' } },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{"room":"kit' },
    },
    {
      type: 'content_block_delta',
      index: 1,
      delta: { type: 'input_json_delta', partial_json: 'chen","celsius":21}' },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'tool_use', id: 'toolu_02', name: 'set_temperature', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '{"room":"study","celsius":18}' },
    },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 61 } },
    { type: 'message_stop' },
  ];
}

/** An OpenAI Chat Completions stream: two parallel calls with interleaved fragments. */
function openAIChatStream(): unknown[] {
  const chunk = (delta: unknown, finish: string | null = null): unknown => ({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  return [
    // Azure opens with a chunk that has no choices at all.
    { id: '', object: 'chat.completion.chunk', choices: [] },
    chunk({ role: 'assistant', content: null }),
    chunk({
      tool_calls: [
        { index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '' } },
      ],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
    chunk({
      tool_calls: [
        { index: 1, id: 'call_b', type: 'function', function: { name: 'get_time', arguments: '' } },
      ],
    }),
    chunk({
      tool_calls: [
        { index: 1, function: { arguments: '{"zone":"CET"}' } },
        { index: 0, function: { arguments: '"Oslo"}' } },
      ],
    }),
    chunk({}, 'tool_calls'),
    { id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [], usage: { total_tokens: 90 } },
  ];
}

/** An OpenAI Responses API stream: a reasoning item, then two function calls. */
function openAIResponsesStream(): unknown[] {
  return [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
    {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_x', name: 'search', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"q":' },
    { type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '"llm"}' },
    {
      type: 'response.function_call_arguments.done',
      output_index: 1,
      item_id: 'fc_1',
      arguments: '{"q":"llm"}',
    },
    {
      type: 'response.output_item.done',
      output_index: 1,
      item: { type: 'function_call', id: 'fc_1', call_id: 'call_x', name: 'search', arguments: '{"q":"llm"}' },
    },
    {
      type: 'response.output_item.added',
      output_index: 2,
      item: { type: 'function_call', id: 'fc_2', call_id: 'call_y', name: 'noop', arguments: '' },
    },
    { type: 'response.function_call_arguments.done', output_index: 2, item_id: 'fc_2', arguments: '{}' },
    { type: 'response.completed', response: { id: 'resp_1' } },
  ];
}

async function* asStream(events: unknown[]): AsyncGenerator<unknown> {
  for (const event of events) {
    await Promise.resolve();
    yield event;
  }
}

describe('Anthropic Messages events', () => {
  it('assembles tool_use blocks from content_block_start and input_json_delta', () => {
    const calls = assembleProviderEvents(anthropicStream());
    expect(calls.map((c) => [c.id, c.name, c.parsedArguments])).toEqual([
      ['toolu_01', 'set_temperature', { room: 'kitchen', celsius: 21 }],
      ['toolu_02', 'set_temperature', { room: 'study', celsius: 18 }],
    ]);
    expect(calls.map((c) => c.index)).toEqual([1, 2]);
    expect(calls.every((c) => c.batch === 0)).toBe(true);
  });

  it('does not forward the placeholder input as arguments', () => {
    const adapt = createAnthropicAdapter();
    const [opened] = adapt({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_01', name: 'lookup', input: {} },
    });
    expect(opened).toEqual({ index: 0, id: 'toolu_01', name: 'lookup' });
  });

  it('is needed: forwarding the placeholder input by hand is refused once text follows', () => {
    const byHand: ToolCallDelta[] = [
      { index: 0, id: 'toolu_01', name: 'lookup', arguments: {} },
      { index: 0, arguments: '{"q":"x"}' },
    ];
    expect(() => assembleToolCalls(byHand)).toThrow(AmbiguousDeltaError);
  });

  it('reads a tool that takes no arguments as an empty object', () => {
    const calls = assembleProviderEvents([
      { type: 'message_start', message: {} },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_01', name: 'list_rooms', input: {} },
      },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
      { type: 'content_block_stop', index: 0 },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.arguments).toBe('{}');
  });

  it('keeps an input that already has content, for gateways that send it whole', () => {
    const calls = assembleProviderEvents([
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_01', name: 'lookup', input: { q: 'x' } },
      },
      { type: 'content_block_stop', index: 0 },
    ]);
    expect(calls[0]?.parsedArguments).toEqual({ q: 'x' });
  });

  const withServerTool = (): unknown[] => [
    { type: 'message_start', message: {} },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'server_tool_use', id: 'srvtoolu_01', name: 'web_search', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"query":"weather oslo"}' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_01', content: [] },
    },
    { type: 'content_block_stop', index: 1 },
    {
      type: 'content_block_start',
      index: 2,
      content_block: { type: 'tool_use', id: 'toolu_02', name: 'notify', input: {} },
    },
    {
      type: 'content_block_delta',
      index: 2,
      delta: { type: 'input_json_delta', partial_json: '{"text":"rain"}' },
    },
    { type: 'content_block_stop', index: 2 },
  ];

  it('leaves out server side tool calls, and their argument fragments with them', () => {
    const calls = assembleProviderEvents(withServerTool());
    expect(calls.map((c) => c.name)).toEqual(['notify']);
  });

  it('includes server side tool calls when asked', () => {
    const calls = assembleProviderEvents(withServerTool(), { serverTools: true });
    expect(calls.map((c) => [c.id, c.name])).toEqual([
      ['srvtoolu_01', 'web_search'],
      ['toolu_02', 'notify'],
    ]);
    expect(calls[0]?.parsedArguments).toEqual({ query: 'weather oslo' });
  });

  it('forgets skipped blocks when a new message starts', () => {
    const adapt = createAnthropicAdapter();
    const [skipStart, skipDelta] = withServerTool().slice(1, 3);
    expect(adapt(skipStart)).toEqual([]);
    expect(adapt(skipDelta)).toEqual([]);
    adapt({ type: 'message_start', message: {} });
    expect(adapt(skipDelta)).toEqual([{ index: 0, arguments: '{"query":"weather oslo"}' }]);
  });

  it('forwards fragments for a block it never saw open, so the assembler refuses them', () => {
    const joinedLate = [
      { type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"a":1}' } },
    ];
    expect(() => assembleProviderEvents(joinedLate)).toThrow(IncompleteToolCallError);
  });

  it('ignores text, thinking and signature deltas', () => {
    const adapt = createAnthropicAdapter();
    expect(adapt({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{' } })).toEqual([]);
    expect(
      adapt({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '{' } }),
    ).toEqual([]);
    expect(adapt({ type: 'message_stop' })).toEqual([]);
  });
});

describe('OpenAI Chat Completions chunks', () => {
  it('assembles interleaved parallel calls, including two deltas in one chunk', () => {
    const calls = assembleProviderEvents(openAIChatStream());
    expect(calls.map((c) => [c.id, c.name, c.parsedArguments])).toEqual([
      ['call_a', 'get_weather', { city: 'Oslo' }],
      ['call_b', 'get_time', { zone: 'CET' }],
    ]);
  });

  it('forwards the tool call entries untouched', () => {
    const entry = { index: 0, id: 'call_a', type: 'function', function: { name: 'f', arguments: '' } };
    const deltas = fromOpenAIChatChunk({ choices: [{ index: 0, delta: { tool_calls: [entry] } }] });
    expect(deltas).toHaveLength(1);
    expect(deltas[0]).toBe(entry);
  });

  it('reads one choice only, so n > 1 does not look like an index restart', () => {
    const chunk = {
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, id: 'c0', function: { name: 'a', arguments: '{}' } }] } },
        { index: 1, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'b', arguments: '{}' } }] } },
      ],
    };
    expect(assembleProviderEvents([chunk]).map((c) => c.name)).toEqual(['a']);
    expect(assembleProviderEvents([chunk], { choice: 1 }).map((c) => c.name)).toEqual(['b']);
  });

  it('reads the legacy function_call delta as one call', () => {
    const calls = assembleProviderEvents([
      { choices: [{ index: 0, delta: { function_call: { name: 'lookup', arguments: '' } } }] },
      { choices: [{ index: 0, delta: { function_call: { arguments: '{"q":' } } }] },
      { choices: [{ index: 0, delta: { function_call: { arguments: '"x"}' } } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'function_call' }] },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.id).toBeNull();
    expect(calls[0]?.parsedArguments).toEqual({ q: 'x' });
  });

  it('still refuses an index restart that arrives through the adapter', () => {
    const chunk = (args: string): unknown => ({
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }],
    });
    const events = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'book_room' } }] } }] },
      chunk('{"city":"Paris"}'),
      chunk('{"city":"Tokyo"}'),
    ];
    expect(() => assembleProviderEvents(events)).toThrow(FusedArgumentsError);
  });

  it('forwards a custom tool entry as it is, which the assembler refuses for lack of a name', () => {
    const chunk = {
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, id: 'call_c', type: 'custom', custom: { name: 'sh', input: 'ls' } }] } },
      ],
    };
    expect(() => assembleProviderEvents([chunk])).toThrow(IncompleteToolCallError);
  });

  it('returns nothing for chunks with no tool content', () => {
    expect(fromOpenAIChatChunk({ choices: [] })).toEqual([]);
    expect(fromOpenAIChatChunk({ choices: [{ index: 0, delta: { content: 'hi' } }] })).toEqual([]);
    expect(fromOpenAIChatChunk({ choices: [{ index: 0, delta: { tool_calls: null } }] })).toEqual([]);
    expect(fromOpenAIChatChunk(null)).toEqual([]);
  });
});

describe('OpenAI Responses events', () => {
  it('assembles function calls keyed by output_index, with the call_id as the id', () => {
    const calls = assembleProviderEvents(openAIResponsesStream());
    expect(calls.map((c) => [c.id, c.name, c.parsedArguments, c.index])).toEqual([
      ['call_x', 'search', { q: 'llm' }, 1],
      ['call_y', 'noop', {}, 2],
    ]);
  });

  it('does not forward item_id, which would open a second call at the same index', () => {
    const [delta] = fromOpenAIResponsesEvent({
      type: 'response.function_call_arguments.delta',
      output_index: 1,
      item_id: 'fc_1',
      delta: '{"q":',
    });
    expect(delta).toEqual({ index: 1, arguments: '{"q":' });

    const byHand: ToolCallDelta[] = [
      { index: 1, id: 'call_x', name: 'search' },
      { index: 1, id: 'fc_1', arguments: '{"q":"llm"}' },
    ];
    expect(() => assembleToolCalls(byHand)).toThrow(IncompleteToolCallError);
  });

  it('ignores output items that are not function calls', () => {
    expect(
      fromOpenAIResponsesEvent({
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: 'msg_1' },
      }),
    ).toEqual([]);
    expect(fromOpenAIResponsesEvent({ type: 'response.output_text.delta', delta: '{' })).toEqual([]);
  });
});

describe('createDeltaAdapter', () => {
  it('works out the dialect from each event', () => {
    for (const events of [anthropicStream(), openAIChatStream(), openAIResponsesStream()]) {
      expect(assembleProviderEvents(events)).toHaveLength(2);
    }
  });

  it('returns nothing for events it does not recognise', () => {
    const adapt = createDeltaAdapter();
    expect(adapt('[DONE]')).toEqual([]);
    expect(adapt(undefined)).toEqual([]);
    expect(adapt([])).toEqual([]);
    expect(adapt({ object: 'something.else' })).toEqual([]);
    expect(adapt({ type: 'error', error: { type: 'overloaded_error' } })).toEqual([]);
  });
});

describe('streams', () => {
  it('toolCallDeltas yields the deltas of an async stream in arrival order', async () => {
    const assembler = new ToolCallAssembler();
    let seen = 0;
    for await (const delta of toolCallDeltas(asStream(openAIChatStream()))) {
      assembler.push(delta);
      seen++;
    }
    expect(seen).toBe(5);
    expect(assembler.end().map((c) => c.name)).toEqual(['get_weather', 'get_time']);
  });

  it('assembleToolCallStream reads async and plain iterables alike', async () => {
    const fromAsync = await assembleToolCallStream(asStream(anthropicStream()));
    const fromArray = await assembleToolCallStream(anthropicStream());
    expect(fromAsync).toEqual(fromArray);
    expect(fromAsync.map((c) => c.id)).toEqual(['toolu_01', 'toolu_02']);
  });

  it('assembleToolCallStream rejects with the assembly error', async () => {
    const cutOff = anthropicStream().slice(0, 8);
    await expect(assembleToolCallStream(asStream(cutOff))).rejects.toThrow(IncompleteToolCallError);
  });

  it('passes options through to the adapter', async () => {
    const chunk = {
      choices: [{ index: 1, delta: { tool_calls: [{ index: 0, function: { name: 'b', arguments: '{}' } }] } }],
    };
    expect(await assembleToolCallStream([chunk])).toEqual([]);
    expect(await assembleToolCallStream([chunk], { choice: 1 })).toHaveLength(1);
  });
});

describe('snapshot', () => {
  it('shows calls while they stream, without parsing or sealing', () => {
    const assembler = new ToolCallAssembler();
    expect(assembler.snapshot()).toEqual([]);

    assembler.push({ index: 0, id: 'call_a', function: { name: 'get_weather', arguments: '' } });
    assembler.push({ index: 0, function: { arguments: '{"city":' } });
    expect(assembler.snapshot()).toEqual([
      {
        id: 'call_a',
        name: 'get_weather',
        arguments: '{"city":',
        complete: false,
        index: 0,
        slot: 0,
        batch: 0,
        fragments: 2,
      },
    ]);

    assembler.push({ index: 0, function: { arguments: '"Oslo"}' } });
    expect(assembler.snapshot()[0]?.complete).toBe(true);

    // Reading a snapshot does not close anything.
    assembler.push({ index: 1, id: 'call_b', function: { name: 'get_time' } });
    expect(assembler.snapshot().map((c) => c.complete)).toEqual([true, false]);
    expect(assembler.end()).toHaveLength(2);
  });

  it('reports a call as complete before the response ends', () => {
    const assembler = new ToolCallAssembler();
    const adapt = createDeltaAdapter();
    const readyAt: number[] = [];
    anthropicStream().forEach((event, i) => {
      assembler.pushMany(adapt(event));
      const ready = assembler.snapshot().filter((c) => c.complete).length;
      if (ready > readyAt.length) readyAt.push(i);
    });
    // The first call closes on its last fragment, well before message_stop.
    expect(readyAt).toEqual([8, 11]);
  });

  it('never calls an empty argument buffer complete, since providers open calls with one', () => {
    const assembler = new ToolCallAssembler();
    assembler.push({ index: 0, id: 'call_a', function: { name: 'list_rooms' } });
    expect(assembler.snapshot()[0]?.complete).toBe(false);
    assembler.push({ index: 0, function: { arguments: '' } });
    expect(assembler.snapshot()[0]?.complete).toBe(false);
    expect(assembler.end()[0]?.arguments).toBe('{}');
  });

  it('never calls a nameless call complete', () => {
    const assembler = new ToolCallAssembler();
    assembler.push({ index: 0, function: { arguments: '{}' } });
    expect(assembler.snapshot()[0]).toMatchObject({ name: '', arguments: '{}', complete: false });
  });

  it('stays readable after end and empties on reset', () => {
    const assembler = new ToolCallAssembler();
    assembler.push({ index: 0, function: { name: 'f', arguments: '{}' } });
    assembler.end();
    expect(assembler.snapshot()).toHaveLength(1);
    assembler.reset();
    expect(assembler.snapshot()).toEqual([]);
  });
});
