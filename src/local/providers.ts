import { randomUUID } from 'node:crypto';
import { check, integer, nonempty, object, OmnigentError } from '../errors.js';
import { base, frames, lines, parseJSON, streamBody } from '../http.js';
import type { Args, Harness, HarnessRequest, Message, Reply, ToolCall, Usage } from './types.js';

export interface ProviderOptions {
  baseUrl?: string;
  headers?: RequestInit['headers'];
  apiKey?: string;
  fetch?: typeof fetch;
  temperature?: number;
  maxOutputTokens?: number;
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  parallelToolCalls?: boolean;
  /** US dollars per million input and output tokens. */
  prices?: { input: number; output: number };
}

function messages(input: HarnessRequest, chat: boolean) {
  const render = (m: Message) => {
    if (m.role === 'tool') {
      return {
        role: m.role,
        content: m.text,
        ...(chat ? { tool_call_id: m.callId } : { tool_name: m.name }),
      };
    }
    const result = { role: m.role, content: m.text };
    if (m.role === 'user' || !m.calls) {
      return result;
    }
    const tool_calls = m.calls.map((c) => ({
      ...(chat ? { id: c.id, type: 'function' } : {}),
      function: { name: c.name, arguments: chat ? JSON.stringify(c.arguments) : c.arguments },
    }));
    return { ...result, tool_calls };
  };
  return [
    ...(input.prompt ? [{ role: 'system', content: input.prompt }] : []),
    ...input.messages.map(render),
  ];
}

function usage(input: unknown, output: unknown, prices: ProviderOptions['prices']): Usage | undefined {
  if (input == null && output == null) {
    return;
  }
  integer(input, 'input token count');
  integer(output, 'output token count');
  const result: Usage = { inputTokens: input, outputTokens: output };
  if (prices) {
    result.costMicros = Math.ceil(input * prices.input + output * prices.output);
  }
  return result;
}

function toolOptions(input: HarnessRequest, options: ProviderOptions) {
  if (!input.tools.length) {
    return {};
  }
  const { toolChoice, parallelToolCalls } = options;
  if (typeof toolChoice === 'object') {
    check(
      toolChoice && input.tools.some((t) => t.name === toolChoice.name),
      'Choose a tool available in the session',
    );
  } else {
    check(
      toolChoice === undefined || ['auto', 'none', 'required'].includes(toolChoice),
      'Invalid tool choice',
    );
  }
  return {
    tools: input.tools.map((fn) => ({ type: 'function', function: fn })),
    tool_choice:
      typeof toolChoice === 'object'
        ? { type: 'function', function: { name: toolChoice.name } }
        : toolChoice,
    parallel_tool_calls: parallelToolCalls,
  };
}

function connection(options: ProviderOptions, defaultUrl: string) {
  const { apiKey, headers, prices, temperature, maxOutputTokens } = options;
  if (temperature !== undefined) {
    check(Number.isFinite(temperature) && temperature >= 0, 'Invalid temperature');
  }
  if (maxOutputTokens !== undefined) {
    integer(maxOutputTokens, 'maxOutputTokens', 1);
  }
  if (prices) {
    check(
      [prices.input, prices.output].every((x) => Number.isFinite(x) && x >= 0),
      'Invalid prices',
    );
  }
  const url = base(options.baseUrl ?? defaultUrl);
  const requestHeaders = new Headers(headers);
  requestHeaders.set('content-type', 'application/json');
  if (apiKey) {
    requestHeaders.set('authorization', 'Bearer ' + apiKey);
  }
  return async (input: HarnessRequest, chat: boolean) => {
    check(nonempty(input.model), 'Choose a model for this harness');
    check(
      input.remainingCostMicros === undefined || prices,
      'Configure prices for a cost-limited session',
      'LIMIT',
    );
    const costLimit =
      prices?.output && input.remainingCostMicros !== undefined
        ? Math.floor(input.remainingCostMicros / prices.output)
        : Infinity;
    const limit = Math.min(maxOutputTokens ?? Infinity, input.remainingTokens ?? Infinity, costLimit);
    check(limit > 0, 'Remaining budget is below one output token', 'LIMIT');
    const cap = Number.isFinite(limit) ? limit : undefined;
    const body = {
      model: input.model,
      stream: true,
      messages: messages(input, chat),
      ...toolOptions(input, options),
      ...(chat
        ? { temperature, max_tokens: cap, stream_options: { include_usage: true } }
        : { options: { temperature, num_predict: cap } }),
    };
    const path = chat ? '/chat/completions' : '/api/chat';
    const response = await (options.fetch ?? fetch)(url + path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: new Headers(requestHeaders),
      redirect: 'error',
      signal: input.signal,
    });
    return streamBody(response, chat ? 'sse' : 'lines');
  };
}

function record(raw: string): Record<string, unknown> {
  const data = parseJSON(raw, 'model stream');
  check(object(data), 'Expected model event', 'PROTOCOL');
  if (data.error) {
    const message = object(data.error) ? data.error.message : data.error;
    throw new OmnigentError('TURN_FAILED', nonempty(message) ? message : 'Model request failed');
  }
  return data;
}

function localCalls(raw: unknown): ToolCall[] {
  check(Array.isArray(raw), 'Invalid tool calls', 'PROTOCOL');
  return raw.map((call) => {
    check(
      object(call) &&
        object(call.function) &&
        nonempty(call.function.name) &&
        object(call.function.arguments),
      'Invalid tool call',
      'PROTOCOL',
    );
    return {
      name: call.function.name,
      id: nonempty(call.id) ? call.id : randomUUID(),
      arguments: call.function.arguments as Args,
    };
  });
}

export function ollama(options: ProviderOptions = {}): Harness {
  const connect = connection(options, 'http://127.0.0.1:11434');
  return async function* (input) {
    for await (const line of lines(await connect(input, false))) {
      if (!line.trim()) {
        continue;
      }
      const data = record(line);
      if (object(data.message)) {
        const message = data.message;
        if (typeof message.content === 'string' && message.content) {
          yield { text: message.content };
        }
        if (message.tool_calls != null) {
          yield { calls: localCalls(message.tool_calls) };
        }
      }
      if (data.done === true) {
        const counts = usage(data.prompt_eval_count, data.eval_count, options.prices);
        if (counts) {
          yield { usage: counts };
        }
        check(data.done_reason !== 'length', 'Model output was truncated', 'LIMIT');
        return;
      }
    }
    throw new OmnigentError('PROTOCOL', 'Ollama stream ended before done');
  };
}

interface CallParts {
  id: string;
  name: string;
  arguments: string;
}
function appendCalls(parts: Map<number, CallParts>, calls: unknown) {
  check(Array.isArray(calls), 'Expected tool call fragments', 'PROTOCOL');
  for (const call of calls) {
    check(object(call), 'Invalid tool call fragment', 'PROTOCOL');
    const index = call.index ?? 0;
    integer(index, 'tool call index');
    const current = parts.get(index) ?? { id: '', name: '', arguments: '' };
    const fn = call.function ?? {};
    check(object(fn), 'Invalid function delta', 'PROTOCOL');
    for (const [key, fragment] of [
      ['id', call.id],
      ['name', fn.name],
      ['arguments', fn.arguments],
    ] as const) {
      if (fragment == null) {
        continue;
      }
      check(typeof fragment === 'string', 'Expected string fragments', 'PROTOCOL');
      current[key] += fragment;
    }
    parts.set(index, current);
  }
}

function assemble(parts: Map<number, CallParts>): ToolCall[] {
  return [...parts]
    .sort(([a], [b]) => a - b)
    .map(([index, part], i) => {
      check(
        index === i && nonempty(part.id) && nonempty(part.name),
        'Incomplete tool call fragments',
        'PROTOCOL',
      );
      const args = parseJSON(part.arguments, 'tool arguments');
      check(object(args), 'Expected an argument object', 'PROTOCOL');
      return { id: part.id, name: part.name, arguments: args as Args };
    });
}

function parseChoice(
  choice: unknown,
  parts: Map<number, CallParts>,
): { reply: Reply; failure?: OmnigentError } {
  check(object(choice) && (choice.index ?? 0) === 0, 'Expected a single completion choice', 'PROTOCOL');
  const reason = choice.finish_reason;
  let failure: OmnigentError | undefined;
  if (reason != null && reason !== 'tool_calls' && reason !== 'stop') {
    failure = new OmnigentError(
      reason === 'length' ? 'LIMIT' : 'TURN_FAILED',
      'Incomplete model output: ' + String(reason),
    );
  }
  const delta = choice.delta;
  check(object(delta), 'Expected a completion delta', 'PROTOCOL');
  if (delta.tool_calls != null) {
    appendCalls(parts, delta.tool_calls);
  }
  check(delta.content == null || typeof delta.content === 'string', 'Invalid text delta', 'PROTOCOL');
  return { reply: { text: delta.content ?? '' }, failure };
}

export function chatCompletions(options: ProviderOptions = {}): Harness {
  const connect = connection(options, 'https://api.openai.com/v1');
  return async function* (input) {
    const parts = new Map<number, CallParts>();
    let incomplete: OmnigentError | undefined;
    for await (const frame of frames(await connect(input, true))) {
      if (frame.data.trim() === '[DONE]') {
        if (incomplete) {
          throw incomplete;
        }
        if (parts.size) {
          yield { calls: assemble(parts) };
        }
        return;
      }
      const data = record(frame.data);
      if (object(data.usage)) {
        const counts = usage(data.usage.prompt_tokens, data.usage.completion_tokens, options.prices);
        if (counts) {
          yield { usage: counts };
        }
      }
      check(
        Array.isArray(data.choices) && data.choices.length <= 1,
        'Invalid completion choices',
        'PROTOCOL',
      );
      if (data.choices.length) {
        // A final usage-only frame can follow a length-limited choice.
        const { reply, failure } = parseChoice(data.choices[0], parts);
        incomplete ??= failure;
        yield reply;
      }
    }
    throw new OmnigentError('PROTOCOL', 'Completion stream ended before [DONE]');
  };
}
