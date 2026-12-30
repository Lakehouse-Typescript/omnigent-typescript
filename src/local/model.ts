import { check, integer, interruptible, object } from '../errors.js';
import { json, type Tools } from './tools.js';
import type {
  ActiveTurn,
  Harness,
  HarnessOutput,
  HarnessRequest,
  Limits,
  Message,
  Reply,
  State,
  ToolCall,
  Usage,
} from './types.js';

export function validateLimits(limits: Limits): void {
  check(object(limits), 'Expected limits');
  for (const [name, value] of Object.entries(limits)) {
    check(['maxSteps', 'maxCalls', 'maxTokens', 'maxCostMicros'].includes(name), 'Unknown limit: ' + name);
    integer(value, name, name === 'maxSteps' ? 1 : 0);
  }
}

export function request(
  state: State,
  turn: ActiveTurn,
  history: Message[],
  tools: Tools,
  signal: AbortSignal,
): HarnessRequest {
  const { maxCostMicros, maxSteps = 16, maxTokens } = state.limits;
  const { costMicros, inputTokens, outputTokens } = state.usage;
  check(turn.steps < maxSteps, 'Model step limit reached', 'LIMIT');
  check(maxTokens === undefined || inputTokens + outputTokens < maxTokens, 'Token limit reached', 'LIMIT');
  check(maxCostMicros === undefined || costMicros < maxCostMicros, 'Cost limit reached', 'LIMIT');
  return {
    step: ++turn.steps,
    sessionId: state.id,
    turnId: turn.id,
    model: state.model,
    prompt: state.prompt,
    messages: structuredClone([...history, ...turn.messages]),
    tools: turn.calls >= (state.limits.maxCalls ?? 64) ? [] : tools.definitions(state.tools),
    signal,
    remainingTokens: maxTokens === undefined ? undefined : maxTokens - inputTokens - outputTokens,
    remainingCostMicros: maxCostMicros === undefined ? undefined : maxCostMicros - costMicros,
  };
}

export function charge(state: State, usage: Usage | undefined): void {
  const { maxTokens, maxCostMicros } = state.limits;
  if (!usage) {
    check(
      maxTokens === undefined && maxCostMicros === undefined,
      'Metered sessions require usage from the harness',
      'LIMIT',
    );
    return;
  }
  const total = { ...state.usage };
  for (const k of ['inputTokens', 'outputTokens', 'costMicros'] as const) {
    if (k === 'costMicros' && usage[k] === undefined) {
      continue;
    }
    const amount = usage[k];
    integer(amount, k);
    total[k] += amount;
    integer(total[k], k);
  }
  state.usage = total;
  check(
    maxCostMicros === undefined || usage.costMicros !== undefined,
    'Cost limit requires reported costMicros',
    'LIMIT',
  );
  check(
    maxTokens === undefined || total.inputTokens + total.outputTokens <= maxTokens,
    'Token limit exceeded',
    'LIMIT',
  );
  check(maxCostMicros === undefined || total.costMicros <= maxCostMicros, 'Cost limit exceeded', 'LIMIT');
}

async function* chunks(output: HarnessOutput, signal: AbortSignal): AsyncGenerator<Reply> {
  check(typeof output === 'object' && output !== null, 'Invalid harness reply', 'PROTOCOL');
  if (!(Symbol.asyncIterator in output)) {
    yield output;
    return;
  }
  const iterator = output[Symbol.asyncIterator]();
  let done = false;
  try {
    while (true) {
      const next = await interruptible(iterator.next(), signal);
      if (next.done) {
        done = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!done) {
      void iterator.return?.().catch(() => {});
    }
  }
}

export async function complete(
  harness: Harness,
  input: HarnessRequest,
  onDelta: (text: string) => Promise<void>,
  onUsage: (usage: Usage | undefined) => Promise<void>,
): Promise<Reply> {
  const { signal } = input;
  signal.throwIfAborted();
  const output = await interruptible(harness(input), signal);
  let usage: Usage | undefined;
  let text = '';
  const calls: ToolCall[] = [];
  for await (const part of chunks(output, signal)) {
    signal.throwIfAborted();
    check(typeof part === 'object' && part !== null, 'Invalid harness chunk', 'PROTOCOL');
    if (part.text !== undefined) {
      check(typeof part.text === 'string', 'Expected a text delta', 'PROTOCOL');
      if (part.text) {
        text += part.text;
        await onDelta(part.text);
      }
    }
    if (part.calls !== undefined) {
      check(Array.isArray(part.calls), 'Expected tool calls', 'PROTOCOL');
      calls.push(...(JSON.parse(json(part.calls)) as ToolCall[]));
    }
    if (part.usage !== undefined) {
      check(
        !usage && typeof part.usage === 'object' && part.usage !== null,
        'Expected one usage report per model step',
        'PROTOCOL',
      );
      usage = structuredClone(part.usage);
      await onUsage(usage);
    }
  }
  if (!usage) {
    await onUsage(undefined);
  }
  check(Boolean(text) || calls.length > 0, 'The harness returned an empty reply', 'PROTOCOL');
  return { text, calls, usage };
}

export function validateBatch(state: State, turn: ActiveTurn, calls: ToolCall[], tools: Tools): void {
  check(turn.calls + calls.length <= (state.limits.maxCalls ?? 64), 'Tool call limit exceeded', 'LIMIT');
  tools.validate(calls, state.tools);
  const ids = new Set(
    turn.messages.flatMap((m) => (m.role === 'assistant' ? (m.calls?.map((c) => c.id) ?? []) : [])),
  );
  for (const call of calls) {
    check(!ids.has(call.id), 'Duplicate tool call ID: ' + call.id, 'PROTOCOL');
    ids.add(call.id);
  }
  turn.calls += calls.length;
}
