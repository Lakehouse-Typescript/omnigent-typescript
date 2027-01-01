# Working with sessions

[Project overview](README.md) · [Quick start](README.md#try-it-offline) · [CLI](README.md#command-line) · [Features](FEATURES.md)

[Review a tool call across processes](#review-a-tool-call-across-processes) · [Register a tool](#register-a-tool) · [Record a published table](#record-a-published-table) · [Stream model output](#stream-model-output) · [Drive a remote session](#drive-a-remote-session)

## Review a tool call across processes

Run `npm ci` and `npm run build` in the project root. The CLI uses a private SQLite file at `~/.omnigent-typescript/sessions.sqlite`. Add `--database ./example.sqlite` to each command to choose a separate file.

The [launcher](examples/warehouse.yaml) selects the `warehouse` harness. The [module](examples/warehouse.mjs) supplies the harnesses and inventory function. Pass application code you trust to `--module`. The YAML holds data, and the module runs with your Node.js process permissions.

```sh
node dist/cli.js run "How many filters?" --config examples/warehouse.yaml --module examples/warehouse.mjs --json
```

Copy `session.id` and `session.pending.id` from the result. Set the two variables to those values. Inspect the item name and arguments before deciding.

```sh
SESSION=your-session-id
REQUEST=your-approval-id
node dist/cli.js show "$SESSION"
node dist/cli.js approve "$SESSION" "$REQUEST" --module examples/warehouse.mjs
node dist/cli.js history "$SESSION"
node dist/cli.js events "$SESSION" --after 2
```

Use `deny` for a declined call. Each decision applies to one call. A later call can request its own decision. A tool can use the combination of `sessionId`, `turnId` and `callId` as an idempotency key for an external service. SQLite coordinates local dispatch. External effects follow the service's own transaction rules.

The transcript now includes the lookup result. Change the harness to continue in the same session or create a separate branch.

```sh
node dist/cli.js fork "$SESSION" --title "Inventory snapshot" --module examples/warehouse.mjs
node dist/cli.js switch "$SESSION" --harness reviewer --module examples/warehouse.mjs
node dist/cli.js resume "$SESSION" "Check the count" --module examples/warehouse.mjs
```

Use `events ID --follow` in a second terminal for a live view. `interrupt ID` ends an active or waiting turn, including a turn left active after a process exited. Review the event log for any tool already dispatched, then use `resume` to send a fresh message. The model sees the transcript through the last completed turn. The event log also retains partial text, failures and decisions.

## Register a tool

Give each tool a JSON Schema for its arguments. A session grants access by name. The default permission is `ask`. Here the application deliberately allows an in-memory read.

```ts
import { Runtime, defineTool } from 'omnigent-typescript';

const inventory = defineTool<{ sku: 'filters' | 'grinders' }>({
  name: 'inventory',
  description: 'Read the quantity in stock.',
  permission: 'allow',
  parameters: {
    type: 'object',
    properties: { sku: { enum: ['filters', 'grinders'] } },
    required: ['sku'],
    additionalProperties: false,
  },
  execute: ({ sku }) => ({ filters: 24, grinders: 3 })[sku],
});

const runtime = new Runtime({
  tools: [inventory],
  harnesses: {
    count: ({ step, messages }) => {
      if (step === 1) {
        return { calls: [{ id: 'lookup', name: 'inventory', arguments: { sku: 'filters' } }] };
      }
      return { text: messages.at(-1)?.text + ' units in stock.' };
    },
  },
});
try {
  const session = runtime.create({ harness: 'count', tools: ['inventory'] });
  console.log((await runtime.run(session.id, 'Count filters')).text);
} finally {
  runtime.close();
}
```

For interactive review, keep the default permission, show `result.session.pending.call` and submit the decision with `runtime.resolve(sessionId, pending.id, 'allow')` or `'deny'`. Keep handlers stable while a decision is pending. Reopen the same database with the trusted module for that session.

## Record a published table

Keep the table in storage and send a short file reference to the model. A SeaweedFS filer supplies the URI, byte size and quoted strong ETag through `filer.reference(path)`. Capture the reference after the writer finishes publishing to its unique path. Use a stable URI and keep storage credentials in the client.

```ts
import { artifact, defineTool, type Artifact, type Runtime } from 'omnigent-typescript';

export function reportTool(publish: (signal: AbortSignal) => Promise<Artifact>) {
  return defineTool({
    name: 'daily_report',
    description: 'Publish the inventory report as Parquet.',
    parameters: { type: 'object', additionalProperties: false },
    async execute(_, { signal }) {
      const file = await publish(signal);
      return artifact({ ...file, format: 'parquet' });
    },
  });
}

export function reports(runtime: Runtime, sessionId: string) {
  return runtime.artifacts(sessionId).filter((item) => item.name === 'daily_report');
}
```

Return the object directly. The model receives JSON text with `type: 'omnigent.artifact'`, `uri`, `size` and `eTag`. Add `format`, `rows` or a 64-digit hexadecimal `sha256` when available. The storage client can use the ETag to check the file version. For example, pass the ordered results of `reports(runtime, id)` to `filer.rangeSource` for a lazy Parquet scan.

SQLite saves the receipt and `tool.completed` together, before the next model step. A receipt remains available if a later step fails or the process stops. Inspect it with `node dist/cli.js artifacts SESSION_ID --database ./sessions.sqlite`. Each entry identifies the original session, turn, call and tool. A fork receives a snapshot of the receipts, including completed tool writes from interrupted turns. Each branch tracks its own new files.

External storage and SQLite commit separately. For a restart between those commits, use a unique path derived from the session, turn and call IDs and reconcile that path before retrying. When a new module has a different argument schema, the pending approval stays available for the compatible module.

## Stream model output

`ollama` uses the native chat endpoint. `chatCompletions` uses a Chat Completions base URL including its API prefix. Pass credentials explicitly to the matching connection. The CLI reads `OPENAI_API_KEY` for its default chat host and `OMNIGENT_MODEL_KEY` for a custom chat URL. Supply the same `--url` and `--module` on subsequent turns. Each process builds its own connections.

```ts
import { Runtime, ollama } from 'omnigent-typescript';

const runtime = new Runtime({
  database: './sessions.sqlite',
  harnesses: { local: ollama({ temperature: 0, maxOutputTokens: 128 }) },
});
try {
  const session = runtime.create({
    harness: 'local',
    model: 'qwen2.5:0.5b',
    limits: { maxSteps: 4, maxTokens: 4096 },
  });
  await runtime.run(session.id, 'Name the capital of France.', {
    timeoutMs: 60_000,
    onEvent(event) {
      if (event.type === 'response.output_text.delta') process.stdout.write(event.delta);
    },
  });
} finally {
  runtime.close();
}
```

A custom harness can return an async iterable. Yield text as it arrives, complete tool calls with stable IDs, and one usage report per step. Pass the supplied signal to asynchronous work. Event callbacks run after persistence and apply backpressure. A separate reader can replay the journal with `runtime.watch(id, { after, follow: true, signal })`.

## Drive a remote session

Set `OMNIGENT_URL` for the CLI or pass `--server`. For deployments with access controls, supply the headers configured by your deployment to the library's `OmnigentClient` constructor. Choose an available registration from the catalog. A configured upstream runner handles inference.

```sh
node dist/cli.js remote health
node dist/cli.js remote catalog
node dist/cli.js remote create REGISTRATION_ID --title "Inventory"
node dist/cli.js remote run SESSION_ID "Count filters" --stream
node dist/cli.js remote history SESSION_ID
```

The following example reads a remote session and declines a request for confirmation. Choose explicit decision logic appropriate for your application.

```ts
import { OmnigentClient } from 'omnigent-typescript/client';

const client = new OmnigentClient({ baseUrl: process.env.OMNIGENT_URL });
const id = process.env.OMNIGENT_SESSION_ID!;
const answer = await client.sessions.query(id, 'Summarize the inventory.', {
  timeoutMs: 60_000,
  onElicitation: () => ({ action: 'decline' }),
});
console.log(answer.text);
```

Use one producer at a time for a remote session. For independent activity use separate sessions. If the connection ends early, open a new subscription and inspect `get` and `history` to reconcile the latest state before sending more input. Closing the subscription releases the reader. Call `sessions.interrupt(id)` to end the remote work.
