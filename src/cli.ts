#!/usr/bin/env node
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { check, integer, nonempty, OmnigentError } from './errors.js';
import {
  Runtime,
  ollama,
  chatCompletions,
  parseLauncher,
  type RuntimeOptions,
  type SessionOptions,
  type TurnResult,
} from './local/index.js';
import { OmnigentClient, failure, type ServerEvent } from './remote/index.js';

const help = `omnigent-typescript   Run and inspect sessions

Usage: omnigent-typescript COMMAND [arguments] [options]

  demo                                       Offline inventory lookup
  run <message> --model NAME                 Start a local session
  resume <id> <message>                      Continue a saved conversation
  approve|deny <id> <approval-id>            Resolve one pending call
  list | show <id> | history <id>            Inspect saved sessions
  artifacts <id>                             List published file receipts
  events <id> [--after N] [--follow]         Replay events as JSON lines
  fork <id> [--title TEXT]                   Start a branch
  switch <id> --harness NAME [--model NAME]  Change the next turn's harness
  interrupt <id>                             End an active turn

  remote health | catalog | list             Inspect a server
  remote create <registration-id>             Start a remote session
  remote show|history|journal|watch <id>      Read a remote session
  remote run <id> <message>                  Send a turn and wait
  remote approve|deny <id> <request-id>       Resolve a server request
  remote fork|interrupt <id>                 Branch or interrupt

  --database PATH     SQLite file, defaults to ~/.omnigent-typescript/sessions.sqlite
  --config PATH       YAML launcher for a new session
  --module PATH       Trusted JS file exporting harnesses, tools or policy
  --harness NAME      ollama (default), chat or a registered name
  --url URL           Model base URL, including /v1 for chat
  --server URL        Omnigent base URL, defaults to http://127.0.0.1:6767
  --timeout MS        Deadline in milliseconds
  --stream            Print turn events as JSON lines
  --json              Print a structured turn result
  -h, --help          Show this page
  --version           Print the installed version

Example:
  omnigent-typescript demo`;

const flags = {
  database: { type: 'string' },
  config: { type: 'string' },
  module: { type: 'string' },
  title: { type: 'string' },
  harness: { type: 'string' },
  model: { type: 'string' },
  url: { type: 'string' },
  server: { type: 'string' },
  timeout: { type: 'string' },
  after: { type: 'string' },
  stream: { type: 'boolean' },
  follow: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  json: { type: 'boolean' },
} as const;
type Flags = ReturnType<typeof parse>['values'];
function parse() {
  return parseArgs({ allowPositionals: true, options: flags });
}
function print(value: unknown) {
  console.log(JSON.stringify(value));
}
function required(value: string | undefined, name = 'session ID'): string {
  check(nonempty(value), 'Provide a ' + name);
  return value;
}
function time(value?: string) {
  if (value === undefined) {
    return undefined;
  }
  const n = Number(value);
  integer(n, 'timeout', 1, 2147483647);
  return n;
}
function settings(flags: Flags): Partial<SessionOptions> {
  const result: Partial<SessionOptions> = {};
  if (flags.harness !== undefined) {
    result.harness = flags.harness;
  }
  if (flags.model !== undefined) {
    result.model = flags.model;
  }
  if (flags.title !== undefined) {
    result.title = flags.title;
  }
  return result;
}
async function openRuntime(flags: Flags) {
  const home = join(homedir(), '.omnigent-typescript');
  if (!flags.database) {
    await mkdir(home, { recursive: true, mode: 0o700 });
  }
  const custom: Partial<RuntimeOptions> = flags.module
    ? await import(pathToFileURL(resolve(flags.module)).href)
    : {};
  const apiKey = flags.url ? process.env.OMNIGENT_MODEL_KEY : process.env.OPENAI_API_KEY;
  return new Runtime({
    database: flags.database ?? join(home, 'sessions.sqlite'),
    tools: custom.tools,
    policy: custom.policy,
    harnesses: {
      ollama: ollama({ baseUrl: flags.url }),
      chat: chatCompletions({ baseUrl: flags.url, apiKey }),
      ...custom.harnesses,
    },
  });
}
async function localTurn(
  rt: Runtime,
  command: string,
  args: string[],
  flags: Flags,
  signal: AbortSignal,
): Promise<TurnResult> {
  const options = { signal, timeoutMs: time(flags.timeout), onEvent: flags.stream ? print : undefined };
  if (command === 'run') {
    const input = required(args.join(' '), 'message');
    const launcher = flags.config ? parseLauncher(await readFile(flags.config, 'utf8')) : undefined;
    const config = { harness: 'ollama', ...launcher, ...settings(flags) };
    if (['chat', 'ollama'].includes(config.harness)) {
      required(config.model, 'model');
    }
    const { id } = rt.create(config);
    if (!flags.json && !flags.stream) {
      console.error('Session ' + id);
    }
    return rt.run(id, input, options);
  }
  const id = required(args[0]);
  if (command === 'resume') {
    return rt.run(id, required(args.slice(1).join(' '), 'message'), options);
  }
  return rt.resolve(
    id,
    required(args[1], 'pending approval ID'),
    command === 'approve' ? 'allow' : 'deny',
    options,
  );
}
function display(result: TurnResult, flags: Flags) {
  if (flags.stream) {
    return;
  }
  if (flags.json) {
    print(result);
    return;
  }
  if (result.session.pending) {
    const { id, call } = result.session.pending;
    console.log('Approval requested for ' + call.name + ' ' + JSON.stringify(call.arguments));
    console.log('Choose approve or deny with ' + result.session.id + ' ' + id);
  } else {
    console.log(result.text);
  }
}
async function local(command: string, args: string[], flags: Flags, signal: AbortSignal) {
  const rt = await openRuntime(flags);
  try {
    if (['run', 'resume', 'approve', 'deny'].includes(command)) {
      display(await localTurn(rt, command, args, flags, signal), flags);
      return;
    }
    if (command === 'list') {
      print(rt.list());
      return;
    }
    const id = required(args[0]);
    switch (command) {
      case 'show':
        print(rt.get(id));
        return;
      case 'artifacts':
        print(rt.artifacts(id));
        return;
      case 'history':
        print(rt.history(id));
        return;
      case 'fork':
        print(rt.fork(id, settings(flags)));
        return;
      case 'switch':
        required(flags.harness, 'harness');
        print(rt.update(id, settings(flags)));
        return;
      case 'interrupt':
        print(rt.interrupt(id));
        return;
      case 'events':
        for await (const event of rt.watch(id, {
          after: Number(flags.after ?? 0),
          follow: flags.follow,
          signal,
        })) {
          print(event);
        }
        return;
      default:
        throw new OmnigentError('INVALID_INPUT', 'Unknown command. Use --help.');
    }
  } finally {
    rt.close();
  }
}

async function remoteTurn(events: AsyncIterable<ServerEvent>) {
  for await (const event of events) {
    print(event);
    const error = failure(event);
    if (error) {
      throw error;
    }
    if (
      event.type === 'response.elicitation_request' ||
      (event.type === 'response.output_item.done' && event.item?.status === 'action_required')
    ) {
      return;
    }
  }
}
async function remote([command, key, ...args]: string[], flags: Flags, signal: AbortSignal) {
  const opts = { signal, timeoutMs: time(flags.timeout) };
  const client = new OmnigentClient({ baseUrl: flags.server ?? process.env.OMNIGENT_URL });
  const { sessions } = client;
  if (command === 'health') {
    print({ status: await client.health(opts), version: await client.version(opts) });
    return;
  }
  if (command === 'list') {
    print(await sessions.list({}, opts));
    return;
  }
  if (command === 'catalog') {
    print(await client.registrations({ limit: 100 }, opts));
    return;
  }
  const id = required(key, command === 'create' ? 'registration ID' : 'session ID');
  switch (command) {
    case 'show':
      print(await sessions.get(id, opts));
      return;
    case 'create':
      print(
        await sessions.create(
          {
            agent_id: id,
            title: flags.title,
            model_override: flags.model,
            harness_override: flags.harness,
          },
          opts,
        ),
      );
      return;
    case 'history':
      for await (const row of sessions.history(id, {}, opts)) {
        print(row);
      }
      return;
    case 'journal':
      print(await sessions.journal(id, {}, opts));
      return;
    case 'watch':
      for await (const event of sessions.stream(id, opts)) {
        print(event);
      }
      return;
    case 'fork':
      print(await sessions.fork(id, { title: flags.title }, opts));
      return;
    case 'interrupt':
      print(await sessions.interrupt(id, opts));
      return;
    case 'approve':
    case 'deny':
      print(
        await sessions.resolve(
          id,
          required(args[0], 'request ID'),
          { action: command === 'approve' ? 'accept' : 'decline' },
          opts,
        ),
      );
      return;
    case 'run': {
      const text = required(args.join(' '), 'message');
      if (flags.stream) {
        await remoteTurn(sessions.send(id, text, opts));
        return;
      }
      const result = await sessions.query(id, text, opts);
      if (flags.json) {
        print(result);
      } else {
        console.log(result.text);
      }
      return;
    }
    default:
      throw new OmnigentError('INVALID_INPUT', 'Unknown remote command. Use --help.');
  }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    const { version } = createRequire(import.meta.url)('../package.json') as { version: string };
    console.log(version);
    return;
  }
  const {
    values,
    positionals: [command, ...args],
  } = parse();
  if (values.help || !command) {
    console.log(help);
    return;
  }
  check(!(values.json && values.stream), 'Choose --stream or --json');
  if (command === 'demo') {
    await import(new URL('../examples/inventory.mjs', import.meta.url).href);
    return;
  }
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once('SIGINT', cancel);
  try {
    if (command === 'remote') {
      await remote(args, values, stop.signal);
    } else {
      await local(command, args, values, stop.signal);
    }
  } finally {
    process.off('SIGINT', cancel);
  }
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  if (error instanceof Error && 'code' in error && error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    console.error('Run omnigent-typescript --help for usage.');
  }
  process.exitCode = error instanceof Error && error.name === 'AbortError' ? 130 : 1;
});
