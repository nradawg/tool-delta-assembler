/**
 * Adapters from the events providers actually put on the wire to the one delta
 * shape the assembler reads.
 *
 * They exist because forwarding the raw events is not the same as forwarding the
 * deltas. An Anthropic `content_block_start` carries `input: {}` as a
 * placeholder, and handing that to the assembler as arguments would mark the
 * call as already delivered whole. An OpenAI Responses argument delta carries an
 * `item_id` that is a different string from the `call_id` the call was opened
 * with, and forwarding it as the id would open a second call at the same index.
 * Each adapter drops exactly the fields that would mislead the routing and keeps
 * the ones that decide it.
 *
 * Nothing here imports a provider SDK. Events are read structurally, so the same
 * code accepts SDK objects, parsed SSE payloads, and recorded fixtures.
 */
import { ToolCallAssembler } from './assembler.js';
import type { AssembledToolCall, ToolCallDelta } from './types.js';

export interface AdapterOptions {
  /**
   * Which `choices[].index` to read from Chat Completions chunks. Defaults to 0.
   * With `n > 1` every choice numbers its tool calls from zero, so reading them
   * all into one assembler would look like an index restart on every chunk.
   */
  choice?: number;
  /**
   * Also surface the calls a provider runs on its own side (`server_tool_use`
   * and `mcp_tool_use` blocks on Anthropic). Off by default, because an agent
   * loop that dispatches every assembled call would try to run a tool it was
   * never asked to run.
   */
  serverTools?: boolean;
}

/** Turns one provider event into the tool call deltas it carries, possibly none. */
export type DeltaAdapter = (event: unknown) => ToolCallDelta[];

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Read one OpenAI Chat Completions chunk, or anything that copies its shape.
 * The entries of `choices[].delta.tool_calls` are forwarded untouched, so a
 * malformed one is still reported by the assembler rather than hidden here. The
 * legacy single `function_call` delta is read as the call at index 0.
 */
export function fromOpenAIChatChunk(chunk: unknown, options: AdapterOptions = {}): ToolCallDelta[] {
  if (!isRecord(chunk) || !Array.isArray(chunk.choices)) return [];
  const wanted = options.choice ?? 0;
  const out: ToolCallDelta[] = [];
  for (const choice of chunk.choices) {
    if (!isRecord(choice)) continue;
    // A choice that reports no index is the only choice there is.
    const at = typeof choice.index === 'number' ? choice.index : 0;
    if (at !== wanted) continue;
    const delta = choice.delta;
    if (!isRecord(delta)) continue;
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        if (call !== null && call !== undefined) out.push(call as ToolCallDelta);
      }
    }
    if (isRecord(delta.function_call)) {
      out.push({ index: 0, function: delta.function_call as ToolCallDelta['function'] });
    }
  }
  return out;
}

/**
 * Read one OpenAI Responses API stream event. A call opens on
 * `response.output_item.added` and its arguments arrive on
 * `response.function_call_arguments.delta`. The `output_index` is the routing
 * key on both. The `item_id` on the argument events is deliberately not
 * forwarded: it names the output item, not the call, and it never equals the
 * `call_id` that has to be echoed back with the tool result.
 */
export function fromOpenAIResponsesEvent(event: unknown): ToolCallDelta[] {
  if (!isRecord(event)) return [];
  const index = typeof event.output_index === 'number' ? event.output_index : null;
  if (event.type === 'response.output_item.added') {
    const item = event.item;
    if (!isRecord(item) || item.type !== 'function_call') return [];
    const delta: ToolCallDelta = {
      index,
      id: text(item.call_id) ?? text(item.id),
      name: text(item.name),
    };
    // The arguments are an empty string here on the real API. A gateway that
    // fills them in early is forwarded as is, and the fused buffer check is
    // what reports it if the same text then arrives again as deltas.
    if (typeof item.arguments === 'string' && item.arguments !== '') {
      delta.arguments = item.arguments;
    }
    return [delta];
  }
  if (event.type === 'response.function_call_arguments.delta') {
    return typeof event.delta === 'string' ? [{ index, arguments: event.delta }] : [];
  }
  return [];
}

/**
 * Build a reader for Anthropic Messages API stream events. A call opens on a
 * `content_block_start` whose block is a `tool_use`, and its arguments arrive
 * as `input_json_delta` events at the same block index.
 *
 * This one is a factory because it has to remember something. An
 * `input_json_delta` does not say what kind of block it belongs to, and server
 * side tool blocks stream their input the same way. Forwarding those fragments
 * without the block that opened them would leave the assembler holding a call
 * with arguments and no name. So the indexes of skipped blocks are remembered
 * and their fragments are skipped with them. Fragments for an index that was
 * never opened at all are still forwarded, so a stream joined partway through
 * is refused by the assembler rather than quietly emptied here.
 */
export function createAnthropicAdapter(options: AdapterOptions = {}): DeltaAdapter {
  const skipped = new Set<number>();
  return (event) => {
    if (!isRecord(event)) return [];
    if (event.type === 'message_start') {
      // Block indexes count from zero again in every message.
      skipped.clear();
      return [];
    }
    const index = event.index;
    if (typeof index !== 'number') return [];

    if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (!isRecord(block)) return [];
      const server = block.type === 'server_tool_use' || block.type === 'mcp_tool_use';
      if (block.type !== 'tool_use' && !(server && options.serverTools === true)) {
        if (server) skipped.add(index);
        return [];
      }
      skipped.delete(index);
      const delta: ToolCallDelta = { index, id: text(block.id), name: text(block.name) };
      // `input` is `{}` on the wire and the real arguments follow as text. Only
      // an input that already has content is the arguments themselves.
      if (isRecord(block.input) && Object.keys(block.input).length > 0) {
        delta.arguments = block.input;
      }
      return [delta];
    }

    if (event.type === 'content_block_delta') {
      const delta = event.delta;
      if (!isRecord(delta) || delta.type !== 'input_json_delta' || skipped.has(index)) return [];
      return typeof delta.partial_json === 'string'
        ? [{ index, arguments: delta.partial_json }]
        : [];
    }
    return [];
  };
}

/**
 * Build a reader that accepts any of the supported event shapes and works out
 * which one it is looking at from the event itself: a `choices` array is Chat
 * Completions, a `type` beginning with `response.` is the Responses API, and
 * any other typed event is read as Anthropic. Events that carry no tool call
 * content (text, usage, pings, stop reasons) produce an empty list.
 *
 * Use one adapter per response, the same as one assembler per response.
 */
export function createDeltaAdapter(options: AdapterOptions = {}): DeltaAdapter {
  const anthropic = createAnthropicAdapter(options);
  return (event) => {
    if (!isRecord(event)) return [];
    if (Array.isArray(event.choices)) return fromOpenAIChatChunk(event, options);
    if (typeof event.type !== 'string') return [];
    if (event.type.startsWith('response.')) return fromOpenAIResponsesEvent(event);
    return anthropic(event);
  };
}

/**
 * The tool call deltas inside a provider stream, in arrival order. Accepts the
 * stream an SDK hands back, or any iterable of already parsed events.
 */
export async function* toolCallDeltas(
  stream: AsyncIterable<unknown> | Iterable<unknown>,
  options: AdapterOptions = {},
): AsyncGenerator<ToolCallDelta, void, undefined> {
  const adapt = createDeltaAdapter(options);
  for await (const event of stream) yield* adapt(event);
}

/** Read a provider stream to its end and assemble every tool call in it. */
export async function assembleToolCallStream(
  stream: AsyncIterable<unknown> | Iterable<unknown>,
  options: AdapterOptions = {},
): Promise<AssembledToolCall[]> {
  const assembler = new ToolCallAssembler();
  for await (const delta of toolCallDeltas(stream, options)) assembler.push(delta);
  return assembler.end();
}

/**
 * The synchronous form of `assembleToolCallStream`, for events that are already
 * in memory: a recorded response replayed in a test, or one transcript line in
 * an eval.
 */
export function assembleProviderEvents(
  events: Iterable<unknown>,
  options: AdapterOptions = {},
): AssembledToolCall[] {
  const adapt = createDeltaAdapter(options);
  const assembler = new ToolCallAssembler();
  for (const event of events) assembler.pushMany(adapt(event));
  return assembler.end();
}
