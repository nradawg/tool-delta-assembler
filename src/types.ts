/**
 * Most providers stream arguments as JSON string fragments. A few deliver the
 * whole document as an already parsed object in a single delta. Both are read,
 * but they are never mixed inside one call, because text concatenated onto a
 * serialized object is neither of the two things it came from.
 */
export type ArgumentsPayload = string | Record<string, unknown>;

/**
 * One provider delta describing part of one tool call. Every field is optional
 * because every field really is optional on the wire: `id` and `name` typically
 * appear only on the first delta of a call, `arguments` only on later ones, and
 * `index` is missing entirely from dialects that send one call per delta. The
 * nested and flat shapes are both read so gateway rewrapped streams need no shim.
 */
export interface ToolCallDelta {
  index?: number | null;
  id?: string | null;
  type?: string | null;
  function?: { name?: string | null; arguments?: ArgumentsPayload | null } | null;
  name?: string | null;
  arguments?: ArgumentsPayload | null;
}

/** A tool call rebuilt from every delta that belonged to it. */
export interface AssembledToolCall {
  /** Provider call id, or null when the provider never sent one. */
  id: string | null;
  /** Full tool name, reassembled if it arrived in fragments. */
  name: string;
  /** Argument text exactly as assembled, with nothing repaired or reordered. */
  arguments: string;
  /** `arguments` parsed once, at seal time. */
  parsedArguments: unknown;
  /** The index the provider reported, or null if it reported none. */
  index: number | null;
  /** Position of this call in the whole response, counting from zero. */
  slot: number;
  /**
   * Which index generation this call belongs to. Stays 0 for providers that
   * number every call in a response uniquely, and increments each time one
   * restarts its numbering partway through.
   */
  batch: number;
  /** How many deltas contributed to this call. */
  fragments: number;
}
