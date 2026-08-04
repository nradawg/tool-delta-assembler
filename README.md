# tool-delta-assembler

Rebuild complete tool calls from provider deltas whose name and arguments arrive split and interleaved, without fusing two calls that happen to share an index.

```ts
import { assembleToolCalls } from 'tool-delta-assembler';

const calls = assembleToolCalls(deltas);

calls[0].name;             // "set_temperature"
calls[0].arguments;        // '{"room":"kitchen","celsius":21}'
calls[0].parsedArguments;  // { room: "kitchen", celsius: 21 }
calls[0].id;               // "call_1", or null if the provider never sent one
```

Push as the stream arrives instead, when you want to fail on the delta that broke things rather than at the end:

```ts
import { ToolCallAssembler } from 'tool-delta-assembler';

const assembler = new ToolCallAssembler();
for await (const delta of toolCallDeltas(response)) assembler.push(delta);
const calls = assembler.end();
```

Zero runtime dependencies. Node builtins only.

## The accumulator everyone writes first

It is about eight lines. Key the partial calls by the `index` on the delta, set the name when one shows up, concatenate the argument fragments in arrival order:

```ts
const entry = calls.get(delta.index) ?? { name: '', args: '' };
if (delta.function.name) entry.name = delta.function.name;
entry.args += delta.function.arguments ?? '';
calls.set(delta.index, entry);
```

This is correct for the common case and silently wrong for a specific one: a provider that restarts its index numbering at zero for a second batch of calls inside the same response. Both batches land in the same entry, and the second call's argument text is concatenated onto the first:

```
{"room":"kitchen","celsius":21}{"room":"study","celsius":18}
```

That is two JSON objects back to back. Nothing about the entry looks wrong, and what happens next depends only on who reads the arguments:

**A strict `JSON.parse` throws**, and the error says the model emitted invalid JSON. The model did not. The merge did. Retrying re-runs a request that was already correct.

**A tolerant reader takes the first balanced object.** Every partial JSON reader in this space does exactly that, because you need one to render arguments while they stream. It returns `{"room":"kitchen","celsius":21}`, which is valid, confident, and missing the second call entirely. The kitchen gets heated, the study never does, and no error is raised anywhere. There is no log line to find later, because from the caller's point of view the model only ever asked for one thing.

Keying by `id` instead fails the mirror way. The id is present only on the first delta of a call, so `calls.get(delta.id ?? '')` puts the first delta of each call in its own bucket and every later fragment in one shared bucket keyed by the empty string. Both real calls end up with empty arguments, and the fused text collects somewhere nobody reads.

## What this does instead

An index is a position in the current batch. An id is an identity that is usually sent once. Neither one alone is a key, so the assembler uses both, and refuses when neither settles the question.

**A known id outranks everything.** If a delta carries an id that has been seen, it routes to that call regardless of what index it reports, and a delta whose id and index disagree is refused rather than resolved in favour of one of them. This is what makes interleaved streams work: fragments for calls 0 and 1 can alternate freely.

**Otherwise the index routes, and four signals mark a call boundary.** Each one is something a provider only does when starting a new call:

- A *different* id at an index that already holds a call. The id is sent on the first delta, so a second id means a second call. This is proof, and it is checked first.
- An id appearing after argument text began on a call whose own first delta had no id.
- A name at an index whose arguments are already a complete JSON value. That call has nothing left to receive. This one catches the hardest variant: a second call to the *same* tool, with no ids anywhere, distinguished by nothing except the fact that the first call's arguments had closed.
- A name that differs from the name already accumulated, once arguments have begun. Names arrive before arguments within a call, in every dialect this targets.

When a boundary opens a call at an index that is still occupied, the numbering has restarted, so every open call is retired at once rather than left as a target. Their indexes are about to be reused too. A later bare fragment aimed at a retired index is refused by name: it could continue the earlier call or begin a new one, and nothing in the delta says which. Fragments that carry their id still route correctly, because an id survives the retirement.

**And a buffer that holds two values is refused even if nothing marked the boundary.** The remaining case is a restart whose first delta carries no id and no name, only argument text. Nothing in that delta distinguishes it from a continuation, so the assembler appends it, and then notices:

```
FusedArgumentsError: Tool call 0 (name "book_room") had accumulated two complete
JSON values at delta 2, where there should be one. The first value ends at offset
27 and more text follows: "{\"city\":\"Paris\",\"nights\":2}" then
"{\"city\":\"Tokyo\",\"nights\":9}". That means the fragments of two separate calls
landed in one buffer. Nothing downstream would report this: a tolerant reader
returns the first value, so one tool runs with entirely plausible arguments and
the other silently never runs at all. [...]
```

The check runs on the delta that introduced the second value, not at the end, so the failure names the exact point where the two calls merged and happens before the rest of the response is buffered.

## The scanner is not a parser

Finding that boundary needs a scan rather than a parse, because the same buffer has three different problems that a parser collapses into one:

| buffer | diagnosis | what to do |
| --- | --- | --- |
| `{"city":"Ber` | the stream was cut off | retry the request |
| `{"a":1}{"b":2}` | two calls were fused | fix the merge, or the id forwarding |
| `{"a":}` | the model emitted bad JSON | retry the request |

`JSON.parse` says "invalid JSON" to all three, which is the wrong instruction for two of them. So the assembler tracks structure instead: string state, escape state, and nesting depth, which is what keeps a `}` inside a search pattern from being read as the end of the arguments and a `\\` before a quote from being read as an escape.

Rescanning the whole buffer after every fragment would be quadratic, and argument buffers arrive in hundreds of fragments, so `ValueBoundaryScanner` carries that state across fragments and scans each character once. Stray closing punctuation after a complete value (`{"a":1}}`) is reported as malformed JSON rather than as a second call, because the character that follows the value cannot open one.

## Known limitations

**A tool name streamed as two identical fragments is recorded once.** A name delta whose text exactly matches the name accumulated so far is treated as a repeat, because several gateways resend the full name on every delta of a call. A name of `"aa"` genuinely split as `"a"` and `"a"` therefore assembles as `"a"`. The alternative rule doubles every name in the repeating dialects, which is the more common stream.

**Two argument objects merged into one call are separated only when a name marks the boundary.** For dialects that deliver arguments as a structured object rather than as text, a second object at the same index opens a second call, but that second call has no name unless the delta carried one, so the response is refused with `IncompleteToolCallError` instead of being split. This is a refusal, not a silent merge, but the error names the wrong problem.

**An empty argument buffer is normalized to `{}`.** A call that received no argument bytes is read as a call to a tool that takes none. That is the only normalization performed here, and it is wrong for a provider that truncates a response between the name and the first argument fragment without signalling it.

**Deltas must arrive in provider order.** Argument fragments are concatenated in the order they are pushed. Nothing reorders them, and nothing could: the fragments carry no sequence numbers, so an out of order stream produces text that is either invalid JSON or, far worse, valid JSON with the wrong values.

**One assembler models one response.** `batch` counts index restarts within a single response. Pushing two responses into one assembler makes the second response's calls look like a restart of the first, which is detected but reported as a batch rather than as the error it is.

## Test

```bash
npm install
npm test   # 93 tests: index restarts, interleaving, fused buffers, malformed deltas, the scanner
```

The tests include the naive index keyed accumulator and the naive id keyed one, and assert that both produce the wrong answer on streams this module gets right.

## License

MIT
