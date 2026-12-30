import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { check, integer, interruptible, nonempty, OmnigentError } from '../errors.js';
import { Store, snapshot } from './store.js';
import { charge, complete, request, validateBatch, validateLimits } from './model.js';
import type { ArtifactReceipt } from './artifacts.js';
import { Tools } from './tools.js';
import type {
  ActiveTurn,
  EventData,
  Harness,
  LocalEvent,
  Message,
  RunOptions,
  RuntimeOptions,
  Session,
  SessionOptions,
  State,
  ToolCall,
  ToolContext,
  TurnResult,
} from './types.js';

function ready(state: State) {
  check(!state.active, 'Finish or interrupt the current turn first', 'BUSY');
}

export class Runtime {
  private readonly store: Store;
  private readonly tools: Tools;
  private readonly harnesses: Map<string, Harness>;
  private readonly running = new Map<string, AbortController>();

  constructor(options: RuntimeOptions) {
    this.harnesses = new Map(Object.entries(options.harnesses));
    for (const [name, fn] of this.harnesses) {
      check(nonempty(name) && typeof fn === 'function', 'Invalid harness');
    }
    this.tools = new Tools(options.tools, options.policy);
    this.store = new Store(options.database);
  }

  private settings(options: SessionOptions): Required<SessionOptions> {
    const {
      harness,
      model = '',
      prompt = '',
      title = '',
      tools = [],
      limits = {},
    } = structuredClone(options);
    check(this.harnesses.has(harness), 'Unknown harness: ' + harness);
    check(
      [model, prompt, title].every((x) => typeof x === 'string'),
      'Model, prompt and title must be strings',
    );
    this.tools.definitions(tools);
    validateLimits(limits);
    return { harness, model, prompt, title, tools, limits };
  }
  private start(options: SessionOptions, parent?: State): Session {
    const parentId = parent?.id;
    const state: State = {
      ...this.settings(options),
      id: randomUUID(),
      parentId,
      revision: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'idle',
      turns: 0,
      usage: { inputTokens: 0, outputTokens: 0, costMicros: 0 },
    };
    this.store.save(
      state,
      { type: 'session.created', parentId },
      {
        history: parent && this.history(parent.id),
        parent,
      },
    );
    return snapshot(state);
  }
  create(options: SessionOptions): Session {
    return this.start(options);
  }
  get(id: string): Session {
    return snapshot(this.store.read(id));
  }
  list(): Session[] {
    return this.store.list();
  }
  history(id: string): Message[] {
    return this.store.history(id);
  }
  artifacts(id: string): ArtifactReceipt[] {
    return this.store.artifacts(id);
  }
  events(id: string, after = 0, limit = 1000): LocalEvent[] {
    return this.store.events(id, after, limit);
  }

  async *watch(
    id: string,
    options: { after?: number; signal?: AbortSignal; pollMs?: number; follow?: boolean } = {},
  ): AsyncGenerator<LocalEvent> {
    const { signal, follow = false, pollMs = 100 } = options;
    integer(pollMs, 'pollMs', 1, 60000);
    let cursor = options.after ?? 0;
    while (true) {
      signal?.throwIfAborted();
      const events = this.events(id, cursor);
      for (const event of events) {
        signal?.throwIfAborted();
        cursor = event.sequence;
        yield event;
      }
      if (events.length === 1000) {
        continue;
      }
      if (!follow) {
        return;
      }
      await delay(pollMs, undefined, { signal });
    }
  }

  update(id: string, changes: Partial<SessionOptions>): Session {
    const state = this.store.read(id);
    ready(state);
    const fields = Object.keys(changes);
    check(
      fields.length > 0 &&
        fields.every((k) => ['title', 'harness', 'model', 'prompt', 'limits', 'tools'].includes(k)),
      'Expected session settings',
    );
    Object.assign(state, this.settings({ ...state, ...changes }));
    this.store.save(state, { type: 'session.updated', fields });
    return snapshot(state);
  }

  fork(id: string, changes: Partial<SessionOptions> = {}): Session {
    const state = this.store.read(id);
    ready(state);
    return this.start({ ...state, ...changes }, state);
  }

  interrupt(id: string): Session {
    const state = this.store.read(id);
    if (state.active) {
      const { id: turnId } = state.active;
      const reason = 'Turn interrupted';
      state.status = 'cancelled';
      delete state.active;
      delete state.pending;
      this.store.save(state, { type: 'turn.cancelled', error: reason }, { turnId });
      this.running.get(turnId)?.abort(new OmnigentError('CANCELLED', reason));
    }
    return snapshot(state);
  }

  async run(id: string, input: string, options: RunOptions = {}): Promise<TurnResult> {
    check(nonempty(input), 'Enter a message');
    const state = this.store.read(id);
    ready(state);
    state.active = {
      id: randomUUID(),
      messages: [{ role: 'user', text: input }],
      steps: 0,
      calls: 0,
      queue: [],
    };
    return this.drive(state, state.active, { type: 'turn.started', input }, options);
  }

  async resolve(
    id: string,
    approvalId: string,
    decision: 'allow' | 'deny',
    options: RunOptions = {},
  ): Promise<TurnResult> {
    const state = this.store.read(id);
    check(decision === 'allow' || decision === 'deny', 'Expected allow or deny');
    check(
      state.status === 'waiting' && state.active && state.pending?.id === approvalId,
      'Approval is stale or belongs to another session',
      'APPROVAL_MISMATCH',
    );
    // A different module may be loaded after a restart. Leave the approval
    // available until this process can handle the whole pending batch.
    this.tools.validate(state.active.queue, state.tools);
    delete state.pending;
    return this.drive(state, state.active, { type: 'approval.resolved', approvalId, decision }, options);
  }

  private async drive(
    state: State,
    turn: ActiveTurn,
    first: EventData,
    options: RunOptions,
  ): Promise<TurnResult> {
    const harness = this.harnesses.get(state.harness);
    check(harness, 'Register the session harness: ' + state.harness);
    this.tools.definitions(state.tools);
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    if (options.timeoutMs !== undefined) {
      integer(options.timeoutMs, 'timeoutMs', 1, 2147483647);
    }
    signal.throwIfAborted();
    const history = this.history(state.id);
    state.status = 'running';
    delete state.lastError;
    const event = this.store.save(state, first);
    const execution = new Execution(this.store, this.tools, state, turn, signal, options.onEvent);
    this.running.set(turn.id, controller);
    const monitor = this.store.monitor(state, controller);
    // An in-memory harness can wait without any other Node handles. Keep the
    // deadline alive until the turn settles, then release it immediately.
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(
            () => controller.abort(new DOMException('Turn deadline exceeded', 'TimeoutError')),
            options.timeoutMs,
          );
    try {
      await execution.notify(event);
      let decision = first.type === 'approval.resolved' ? first.decision : undefined;
      while (true) {
        if (await execution.processCalls(decision)) {
          return { session: snapshot(state), text: '', turnId: turn.id };
        }
        decision = undefined;
        const text = await execution.invoke(harness, history);
        if (!turn.queue.length) {
          state.status = 'idle';
          state.turns++;
          delete state.active;
          const completed = this.store.save(
            state,
            { type: 'turn.completed', text },
            { history: turn.messages, turnId: turn.id },
          );
          await execution.notify(completed);
          return { session: snapshot(state), text, turnId: turn.id };
        }
      }
    } catch (error) {
      const actual = this.store.read(state.id);
      if (actual.status === 'running' && actual.active?.id === turn.id) {
        const message = error instanceof Error ? error.message : String(error);
        actual.status = signal.aborted ? 'cancelled' : 'failed';
        actual.lastError = message;
        actual.usage = state.usage;
        delete actual.active;
        const terminal = this.store.save(
          actual,
          { type: signal.aborted ? 'turn.cancelled' : 'turn.failed', error: message },
          { turnId: turn.id },
        );
        if (!signal.aborted) {
          await execution.notify(terminal).catch(() => {});
        }
      }
      throw error;
    } finally {
      clearTimeout(timer);
      clearInterval(monitor);
      if (this.running.get(turn.id) === controller) {
        this.running.delete(turn.id);
      }
    }
  }
  close(): void {
    check(!this.running.size, 'Wait for running turns before closing', 'BUSY');
    this.store.close();
  }
  [Symbol.dispose](): void {
    this.close();
  }
}

class Execution {
  constructor(
    private store: Store,
    private tools: Tools,
    private state: State,
    private turn: ActiveTurn,
    private signal: AbortSignal,
    private onEvent?: RunOptions['onEvent'],
  ) {}

  async notify(event: LocalEvent) {
    this.signal.throwIfAborted();
    if (this.onEvent) {
      await interruptible(this.onEvent(event), this.signal);
    }
    this.signal.throwIfAborted();
  }
  private async emit(data: EventData) {
    this.signal.throwIfAborted();
    await this.notify(this.store.save(this.state, data));
  }

  async invoke(harness: Harness, history: Message[]): Promise<string> {
    const { state, turn, signal } = this;
    const input = request(state, turn, history, this.tools, signal);
    await this.emit({
      type: 'model.started',
      harness: state.harness,
      model: state.model,
      step: turn.steps,
    });
    check(
      this.store.read(state.id).revision === state.revision,
      'Turn changed before model invocation',
      'CONFLICT',
    );
    const { text = '', calls = [] } = await complete(
      harness,
      input,
      (delta) => this.emit({ type: 'response.output_text.delta', delta }),
      async (usage) => {
        charge(state, usage);
        if (usage) {
          await this.emit({ type: 'session.usage', usage });
        }
      },
    );
    validateBatch(state, turn, calls, this.tools);
    turn.messages.push(calls.length ? { role: 'assistant', text, calls } : { role: 'assistant', text });
    turn.queue = [...calls];
    for (const call of calls) {
      await this.emit({ type: 'tool.requested', call });
    }
    return text;
  }

  private context(call: ToolCall): ToolContext {
    return { sessionId: this.state.id, turnId: this.turn.id, callId: call.id, signal: this.signal };
  }

  async processCalls(decision?: 'allow' | 'deny'): Promise<boolean> {
    const { state, turn } = this;
    while (turn.queue.length) {
      const call = turn.queue[0]!;
      const ctx = this.context(call);
      const permission = await this.tools.permission(call, ctx);
      if (!decision && permission === 'ask') {
        state.status = 'waiting';
        state.pending = { id: randomUUID(), call };
        await this.emit({ type: 'approval.requested', approval: state.pending });
        return true;
      }
      const denied = decision === 'deny' || permission === 'deny';
      decision = undefined;
      let result: { output: string; artifact?: ArtifactReceipt } = { output: 'Tool call declined' };
      if (!denied) {
        await this.emit({ type: 'tool.started', call });
        // An observer may have interrupted the turn from another connection.
        check(
          this.store.read(state.id).revision === state.revision,
          'Turn changed before dispatch',
          'CONFLICT',
        );
        result = await this.tools.execute(call, ctx);
      }
      turn.messages.push({ role: 'tool', callId: call.id, name: call.name, text: result.output });
      turn.queue.shift();
      await this.emit({ type: 'tool.completed', callId: call.id, ...result, denied });
    }
    return false;
  }
}
