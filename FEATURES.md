# API and compatibility

[Project overview](README.md) · [Quick start](README.md#try-it-offline) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

[Entry points](#entry-points) · [Local runtime](#local-runtime) · [Server client](#server-client) · [Local verification](#local-verification)

Omnigent TypeScript is an independent Node.js implementation. The local runtime owns its own SQLite data and executes trusted application callbacks. The remote client targets the [Omnigent session API](https://github.com/omnigent-ai/omnigent/blob/0aac9e4849c6a278275a983695f4042fc4dfa9ff/openapi.json) and the [Python client’s session protocol](https://github.com/omnigent-ai/omnigent/tree/0aac9e4849c6a278275a983695f4042fc4dfa9ff/sdks/python-client). The upstream deployment supplies its own execution environment, identity, permissions and collaboration interface.

## Entry points

| Import | Exports |
| --- | --- |
| `omnigent-typescript` | Full public API |
| `omnigent-typescript/local` | `Runtime`, `defineTool`, `artifact`, `parseLauncher`, `ollama`, `chatCompletions` and related types |
| `omnigent-typescript/client` | `OmnigentClient`, `Sessions`, `SessionFiles`, `message`, `decodeEvents`, `terminal`, `failure`, error classes and wire types |
| `omnigent-typescript/errors` | `OmnigentError`, `HttpError`, `ErrorCode` and validation utilities |

## Local runtime

| Operation | Behavior |
| --- | --- |
| `new Runtime({ harnesses, tools, policy, database })` | Register JavaScript callbacks, with SQLite in memory by default. A filesystem path enables restart and cross-process coordination. |
| `create`, `get`, `list`, `update` | Manage snapshots. Update a completed session's prompt, model, harness, tools, limits or title. |
| `run`, `resolve` | Start a turn or resume its exact pending call. Results contain `session`, `turnId` and `text`. A waiting session exposes `pending.id` and `pending.call`. |
| `history`, `fork` | Read complete messages, or start a new session with a copy of the completed transcript. The fork starts its own usage counters and event sequence. |
| `artifact(file)`, `artifacts(id)` | Return a versioned external file reference from a tool. Look up receipts in completion order after a restart or fork. The receipt index shares the tool completion transaction. |
| `events(id, after, limit)`, `watch(id, options)` | Read events after an exclusive sequence number. The default page size is 1,000. The async iterator walks all pages and optionally follows new events. |
| `interrupt`, `close` | Cancel an active turn, or release the database after pending promises settle. The runtime also supports explicit resource management. |

### Tools and limits

Each step validates the full tool batch against the session allowlist, tool schemas, call IDs and call limit. Tools execute in request order. Once the call allowance is spent, the next model request carries the existing results and an empty tool list. Both model adapters accept an optional `toolChoice` of `auto`, `required`, `none` or `{ name }`, and `parallelToolCalls` controls whether a supporting model can propose a batch. An application policy can request review or decline an individual call. An explicit denial takes precedence, followed by a review request, then permission to proceed. A pending decision is rechecked against the current policy. Use application-owned schemas and callbacks. Store the SQLite file in a private directory, as it contains conversation text, arguments, tool outputs and events.

| Limit | Scope | Default |
| --- | --- | --- |
| `maxSteps` | Model invocations per turn, across approvals | 16 |
| `maxCalls` | Tool requests per turn, including declined calls | 64 |
| `maxTokens` | Reported input plus output tokens across the session | Optional |
| `maxCostMicros` | Reported spend in millionths of a US dollar across the session | Optional |
| `timeoutMs` | Each call to `run` or `resolve` | Optional |

For a cost budget, supply `prices: { input, output }` in dollars per million tokens on each built-in provider. Each usage report rounds up to a whole microdollar. The runtime caps requested output using the remaining budget and checks reported usage before tool dispatch. Providers calculate actual input costs during inference, so a single response can exceed an estimate. For a hard billing ceiling, use provider-side limits as well. A custom harness reports `inputTokens`, `outputTokens` and, for cost limits, `costMicros`.

### Launchers

`parseLauncher` supports YAML with `name`, `description`, `spec_version: 1`, `prompt`, and the short `executor.harness` or nested `executor.config.harness` form. Put `model` alongside the harness. The TypeScript extension `local` holds tool names and limits. Unknown keys, aliases and duplicate mappings raise an error. Use the remote client's bundle upload for full upstream layouts.

## Server client

| Area | Methods |
| --- | --- |
| Connection | `health`, `version`, `registrations`, `registration` |
| `client.sessions` | `create`, `uploadBundle`, `get`, `update`, `list`, `iterate`, `fork`, `children`, `delete` |
| Transcript and journal | `items`, `history`, `journal`, `append` |
| Live requests | `post`, `postMessage`, `send`, `query`, `stream`, `resolve`, `interrupt`, `compact` |
| `client.sessions.files` | `upload`, `list`, `get`, `content`, `delete` |

Wire payloads retain upstream field names. `list` and `items` return cursor pages. `iterate` and `history` advance with `last_id` while `has_more` is true. A repeated cursor raises a protocol error. File uploads accept a named Blob and file content returns a readable byte stream.

`stream` follows live events. `send` subscribes first, waits up to one second for a ready event, posts once and yields through a terminal event. `query` collects text from deltas, then assistant items or completed output as fallbacks. The default turn deadline is 120 seconds. Ordinary requests default to 30 seconds. A standalone subscription runs until closed or aborted. An optional `onTool` handles calls marked `action_required`. Validate the requested tool and arguments in the handler. An optional `onElicitation` returns `accept`, `decline` or `cancel`. The client deduplicates each kind by ID for the duration of the turn.

`HttpError` retains the response status, body and request ID. `OmnigentError.code` distinguishes invalid input, missing sessions, conflicts, pending decisions, tool errors, limits, protocol errors, cancellation and failed turns. Native abort and timeout errors propagate to the caller.

## Local verification

| Command | Checks |
| --- | --- |
| `npm test` | Runtime, providers, HTTP streams, CLI, persistence, process races and interruption |
| `npm run typecheck`, `npm run lint:code`, `npm run format:check` | Strict TypeScript, lint rules and formatting |
| `npm run test:package` | Install the tarball in a clean directory, type-check the examples, import the public entry points and execute the CLI |
| `npm run test:reference` | Start an isolated Omnigent server on loopback. Set `OMNIGENT_CLI` to the absolute executable path or put `omnigent` on PATH. Verified with 0.27.0. |
| `npm run test:models` | Run Qwen 2.5 0.5B on CPU through built sibling checkouts of `ollama-typescript` and `vllm-typescript`. Override paths with `OLLAMA_TS_ROOT`, `VLLM_TS_ROOT` and `OLLAMA_TS_MODELS`. |

The reference check exercises server lifecycle operations, permissions, file contents and live interrupts. Model checks run separately against local inference endpoints. The model checks also run a lookup, persist the pending approval, reopen the database and confirm the model reports the observed count. Use `npm run test:coverage` to measure the compiled library and CLI locally. The default tests use deterministic fixtures and short-lived loopback connections.
