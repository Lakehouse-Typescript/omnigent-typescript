import { abortSignal, check, integer, interruptible, nonempty, object, OmnigentError } from '../errors.js';
import { frames, parseJSON, streamBody } from '../http.js';
import { pathOf, type Transport } from './transport.js';
import type {
  Input,
  QueryResult,
  RequestOptions,
  SendOptions,
  ServerEvent,
  SessionInput,
  WireObject,
} from './types.js';

export function message(input: Input): SessionInput {
  check(
    nonempty(input) ||
      (Array.isArray(input) && input.length > 0 && input.every((x) => object(x) && nonempty(x.type))),
    'Expected a message or content blocks',
  );
  const content = typeof input === 'string' ? [{ type: 'input_text', text: input }] : input;
  return { type: 'message', data: { role: 'user', content } };
}

export async function* decodeEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerEvent> {
  for await (const { data, event } of frames(body)) {
    if (data.trim() === '[DONE]') {
      return;
    }
    const value = parseJSON(data, 'session stream');
    check(object(value), 'Expected a stream event object', 'PROTOCOL');
    const type = value.type ?? event;
    check(
      nonempty(type) && (!event || event === 'message' || event === type),
      'Invalid stream event type',
      'PROTOCOL',
    );
    if (type === 'response.output_text.delta') {
      check(typeof value.delta === 'string', 'Missing text delta', 'PROTOCOL');
    }
    if (type === 'response.output_item.done') {
      check(object(value.item), 'Missing output item', 'PROTOCOL');
    }
    yield { ...value, type };
  }
}

export function terminal(event: ServerEvent): boolean {
  return (
    [
      'response.completed',
      'response.failed',
      'response.incomplete',
      'response.cancelled',
      'turn.completed',
      'turn.failed',
      'turn.cancelled',
      'session.interrupted',
    ].includes(event.type) ||
    (event.type === 'session.status' && event.status === 'failed')
  );
}

export function failure(event: ServerEvent): OmnigentError | undefined {
  if (!terminal(event) || event.type === 'response.completed' || event.type === 'turn.completed') {
    return;
  }
  const error = event.error ?? event.response?.error;
  const text = object(error) ? error.message : undefined;
  const cancelled = event.type.endsWith('cancelled') || event.type === 'session.interrupted';
  return new OmnigentError(cancelled ? 'CANCELLED' : 'TURN_FAILED', nonempty(text) ? text : event.type);
}

function itemText(item: unknown): string {
  if (!object(item) || item.type !== 'message' || item.role !== 'assistant') {
    return '';
  }
  if (typeof item.content === 'string') {
    return item.content;
  }
  if (!Array.isArray(item.content)) {
    return '';
  }
  return item.content
    .map((b) =>
      object(b) && (b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string'
        ? b.text
        : '',
    )
    .join('');
}

export async function collect(
  events: AsyncIterable<ServerEvent>,
  options: SendOptions,
): Promise<QueryResult> {
  let text = '',
    fallback = '';
  let response: WireObject | undefined;
  const files: WireObject[] = [];
  for await (const event of events) {
    const error = failure(event);
    if (error) {
      throw error;
    }
    switch (event.type) {
      case 'response.output_text.delta':
        text += event.delta;
        break;
      case 'response.output_item.done':
        if (
          event.item?.type === 'function_call' &&
          event.item.status === 'action_required' &&
          !options.onTool
        ) {
          throw new OmnigentError('TOOL_DENIED', 'This turn requires a client tool handler');
        }
        fallback += itemText(event.item);
        break;
      case 'response.completed':
        response = event.response;
        break;
      case 'response.output_file.done':
        files.push(event);
        break;
      case 'response.elicitation_request':
        check(
          options.onElicitation,
          'This turn requires a decision: ' + event.elicitation_id,
          'APPROVAL_MISMATCH',
        );
        break;
    }
  }
  if (!text && !fallback && Array.isArray(response?.output)) {
    fallback = response.output.map(itemText).join('');
  }
  return { text: text || fallback, response, files };
}

export async function openStream(http: Transport, id: string, opts: RequestOptions & { idle?: boolean }) {
  const response = await http.request(
    pathOf(id, 'stream'),
    opts,
    'GET',
    undefined,
    { idle: opts.idle },
    true,
  );
  return decodeEvents(await streamBody(response, 'sse'));
}

interface Actions {
  post: (body: SessionInput) => Promise<unknown>;
  resolve: (id: string, body: WireObject) => Promise<unknown>;
}
class Dispatcher {
  private readonly answered = new Set<string>();
  constructor(
    private id: string,
    private options: SendOptions,
    private signal: AbortSignal,
    private actions: Actions,
  ) {}
  async handle(event: ServerEvent) {
    const { onTool, onElicitation } = this.options;
    const { item } = event;
    if (
      event.type === 'response.output_item.done' &&
      item?.type === 'function_call' &&
      item.status === 'action_required' &&
      onTool
    ) {
      const { name, call_id } = item;
      check(nonempty(name) && nonempty(call_id), 'Malformed client call', 'PROTOCOL');
      const key = 'tool/' + call_id;
      if (this.answered.has(key)) {
        return;
      }
      const args =
        typeof item.arguments === 'string' ? parseJSON(item.arguments, 'client tool') : item.arguments;
      check(object(args), 'Expected a tool argument object', 'PROTOCOL');
      this.answered.add(key);
      const output = await interruptible(
        onTool({ sessionId: this.id, callId: call_id, name, arguments: args, signal: this.signal }),
        this.signal,
      );
      check(typeof output === 'string', 'Client tool output must be a string');
      await this.actions.post({ type: 'function_call_output', data: { call_id, output } });
    }
    if (event.type === 'response.elicitation_request' && onElicitation) {
      const { elicitation_id: id, params } = event;
      check(nonempty(id) && object(params), 'Malformed elicitation', 'PROTOCOL');
      const key = 'ask/' + id;
      if (this.answered.has(key)) {
        return;
      }
      this.answered.add(key);
      const result = await interruptible(onElicitation(id, params, this.signal), this.signal);
      check(object(result) && ['accept', 'decline', 'cancel'].includes(result.action), 'Invalid decision');
      await this.actions.resolve(id, result);
    }
  }
}

// The live tail has no replay. Wait for the initial heartbeat where supported,
// but allow older servers to remain quiet until their first input arrives.
async function waitForViewer(next: Promise<IteratorResult<ServerEvent>>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const first = await Promise.race([
      next,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
    check(!first?.done, 'Stream closed before input', 'PROTOCOL');
    if (first) {
      const e = first.value;
      check(
        !terminal(e) && e.type !== 'turn.started' && e.type !== 'response.created',
        'Session is already busy',
        'BUSY',
      );
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function* send(
  http: Transport,
  id: string,
  input: Input,
  options: SendOptions,
): AsyncGenerator<ServerEvent> {
  const body = message(input);
  const { readyTimeoutMs = 1000 } = options;
  integer(readyTimeoutMs, 'readyTimeoutMs', 0, 60000);
  const close = new AbortController();
  const signal = AbortSignal.any([
    close.signal,
    abortSignal({ ...options, timeoutMs: options.timeoutMs ?? 120000 }),
  ]);
  const actions: Actions = {
    post: (event) => http.json(pathOf(id, 'events'), { signal }, 'POST', event),
    resolve: (approval, result) =>
      http.json(pathOf(id, 'elicitations', approval, 'resolve'), { signal }, 'POST', result),
  };
  const dispatch = new Dispatcher(id, options, signal, actions);
  const events = await openStream(http, id, { signal });
  try {
    let next = events.next();
    await waitForViewer(next, readyTimeoutMs);
    await actions.post(body);
    while (true) {
      const result = await next;
      check(
        !result.done,
        'Stream ended before completion. Read the session snapshot before retrying.',
        'PROTOCOL',
      );
      const event = result.value;
      yield structuredClone(event);
      if (terminal(event)) {
        return;
      }
      await dispatch.handle(event);
      next = events.next();
    }
  } finally {
    close.abort();
    await events.return(undefined).catch(() => {});
  }
}
