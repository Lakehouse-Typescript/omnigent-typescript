# Omnigent TypeScript

Run a conversation locally, pause a tool call for review, and continue it after a restart. Switch models or fork the transcript for a second opinion. The package also includes a typed client for an existing [Omnigent server](https://github.com/omnigent-ai/omnigent).

Node.js 22.15+ · [Quick start](#try-it-offline) · [Install from source](#install-from-source) · [CLI](#command-line) · [Guide](https://github.com/Lakehouse-Typescript/omnigent-typescript/blob/main/GUIDE.md) · [API and compatibility](https://github.com/Lakehouse-Typescript/omnigent-typescript/blob/main/FEATURES.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Try it offline

From the repository root, run the [inventory example](examples/inventory.mjs).

```sh
npm ci
npm run demo
```

The example asks for a filter count, saves the approval, opens the database again, and runs a separate review on a fork. It uses a temporary directory and two local functions. Look for these two lines.

```text
24 units in stock.
Last lookup: 24.
```

## Run a local session

A harness receives the transcript and returns text, tool calls, or a stream of chunks. This example runs entirely in memory.

```ts
import { Runtime } from 'omnigent-typescript';

const runtime = new Runtime({
  harnesses: {
    survey: ({ messages }) => ({ text: 'Recorded ' + messages.at(-1)?.text }),
    review: ({ messages }) => ({ text: 'Previous answer: ' + messages.at(-2)?.text }),
  },
});
try {
  const { id } = runtime.create({ harness: 'survey' });
  await runtime.run(id, '24 filters');
  const branch = runtime.fork(id, { harness: 'review' });
  console.log((await runtime.run(branch.id, 'Check the count')).text);
} finally {
  runtime.close();
}
```

For local inference, start an Ollama endpoint with a model you have installed. After `npm run build`, try the command below with your model name.

```sh
node dist/cli.js run "What is the capital of France?" --model qwen2.5:0.5b --stream
node dist/cli.js list
```

For tables and reports in external storage, return a [file receipt](GUIDE.md#record-a-published-table) from the tool. Use `runtime.artifacts(id)` to reopen the same file versions after a restart.

## Connect to a server

The client defaults to `http://127.0.0.1:6767`. It opens a live subscription before posting a message. Use `history` to read saved items and `stream` to follow new events.

```ts
import { OmnigentClient } from 'omnigent-typescript/client';

const client = new OmnigentClient({ baseUrl: process.env.OMNIGENT_URL });
for await (const session of client.sessions.iterate({ limit: 20 })) {
  console.log(session.id, session.title, session.status);
}
```

See the [guide](GUIDE.md) to use the CLI across restarts, set limits, connect another model, and handle live approvals. The [API reference](FEATURES.md) lists the supported pieces of the upstream protocol and the checks you can run locally.

## Command line

After `npm run build`, use `node dist/cli.js --help` for options or `node dist/cli.js --version` to check the version. The installed command is `omnigent-typescript`.

Run `node dist/cli.js demo` to repeat the inventory lookup from the built CLI. Use `history` to read a saved session and `fork` to explore a second outcome from that point.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `omnigent-typescript`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `omnigent-typescript` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/omnigent-typescript" --version
```
