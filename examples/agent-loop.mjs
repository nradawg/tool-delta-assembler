// One turn of an agent loop, replayed from a recorded Anthropic stream so it
// runs offline. Build first, then: node examples/agent-loop.mjs
//
// With a live client the only line that changes is where the events come from:
//   const events = await client.messages.create({ ..., stream: true });
import { ToolCallAssembler, ToolDeltaError, toolCallDeltas } from '../dist/index.js';

const tools = {
  set_temperature: ({ room, celsius }) => `${room} set to ${celsius}C`,
};

async function* recorded() {
  const block = (index, id, json) => [
    { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'set_temperature', input: {} } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '' } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 9) } },
    { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(9) } },
    { type: 'content_block_stop', index },
  ];
  yield { type: 'message_start', message: { role: 'assistant', content: [] } };
  yield* block(0, 'toolu_01', '{"room":"kitchen","celsius":21}');
  yield* block(1, 'toolu_02', '{"room":"study","celsius":18}');
  yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } };
  yield { type: 'message_stop' };
}

const assembler = new ToolCallAssembler();
const announced = new Set();

try {
  for await (const delta of toolCallDeltas(recorded())) {
    assembler.push(delta);
    // Arguments that have closed can be shown, or validated, before the stream ends.
    for (const call of assembler.snapshot()) {
      if (call.complete && !announced.has(call.slot)) {
        announced.add(call.slot);
        console.log(`ready    ${call.name} ${call.arguments}`);
      }
    }
  }

  // Dispatch only from end(): it is what refuses fused, truncated and malformed calls.
  const results = assembler.end().map((call) => ({
    type: 'tool_result',
    tool_use_id: call.id,
    content: tools[call.name](call.parsedArguments),
  }));
  console.log('results ', JSON.stringify(results));
} catch (error) {
  if (!(error instanceof ToolDeltaError)) throw error;
  // Nothing was dispatched. Retry the request rather than running half of it.
  console.error(`refused: ${error.name}`);
  process.exitCode = 1;
}
