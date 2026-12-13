export {
  ToolDeltaError,
  InvalidDeltaError,
  AmbiguousDeltaError,
  FusedArgumentsError,
  IncompleteToolCallError,
  MalformedArgumentsError,
  AssemblerClosedError,
} from './errors.js';

export { ToolCallAssembler } from './assembler.js';

export { scanFirstValue, beginsValue, isBlank, ValueBoundaryScanner } from './scan.js';
export type { ValueScan } from './scan.js';

export {
  fromOpenAIChatChunk,
  fromOpenAIResponsesEvent,
  createAnthropicAdapter,
  createDeltaAdapter,
  toolCallDeltas,
  assembleToolCallStream,
  assembleProviderEvents,
} from './adapters.js';
export type { AdapterOptions, DeltaAdapter } from './adapters.js';

export type {
  ArgumentsPayload,
  AssembledToolCall,
  PendingToolCall,
  ToolCallDelta,
} from './types.js';

import { ToolCallAssembler } from './assembler.js';
import type { AssembledToolCall, ToolCallDelta } from './types.js';

/**
 * Assemble one response worth of deltas into complete tool calls.
 *
 * The deltas have to be the ones the provider sent, in arrival order, with the
 * index and id fields intact. Dropping either field is what makes assembly
 * ambiguous, and this module refuses ambiguity rather than resolving it.
 */
export function assembleToolCalls(deltas: Iterable<ToolCallDelta>): AssembledToolCall[] {
  const assembler = new ToolCallAssembler();
  assembler.pushMany(deltas);
  return assembler.end();
}
