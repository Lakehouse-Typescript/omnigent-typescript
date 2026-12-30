import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runtime, parseLauncher, defineTool } from 'omnigent-typescript';

const call = (id = 'a', n = 2) => ({ id, name: 'double', arguments: { n } });
function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'omni-runtime-'));
  const database = join(dir, 'test.sqlite');
  const executed = [];
  const connections = new Set();
  const connect = (config = {}) => {
    const tool = defineTool({
      name: 'double',
      description: 'Multiply by two',
      parameters: {
        type: 'object',
        properties: { n: { type: 'integer' } },
        required: ['n'],
        additionalProperties: false,
      },
      execute: ({ n }, ctx) => {
        executed.push(ctx.callId);
        return 2 * n;
      },
      ...options.tool,
    });
    const rt = new Runtime({
      database,
      tools: [tool],
      harnesses: {
        local:
          options.model ??
          (({ step, messages }) => (step === 1 ? { calls: [call()] } : { text: messages.at(-1).text })),
        echo: ({ messages }) => ({ text: messages.at(-1).text }),
      },
      ...config,
    });
    connections.add(rt);
    return rt;
  };
  const rt = connect();
  const { id } = rt.create({ harness: 'local', tools: ['double'], ...options.session });
  t.after(() => {
    for (const r of connections) {
      r.close();
    }
    rmSync(dir, { force: true, recursive: true });
  });
  return {
    rt,
    id,
    connect,
    database,
    executed,
    close: (r) => {
      r.close();
      connections.delete(r);
    },
  };
}
test('approval survives a restart, is scoped to one call, and commits history once', async (t) => {
  const { rt, id, connect, close, database, executed } = setup(t);
  const events = [];
  const r = await rt.run(id, 'Twice two', { onEvent: (e) => events.push(e.type) });
  assert.equal(r.session.status, 'waiting');
  assert.equal(r.session.pending.call.arguments.n, 2);
  assert.deepEqual(rt.history(id), []);
  assert.deepEqual(executed, []);
  const approval = r.session.pending.id;
  r.session.pending.call.arguments.n = 11;
  assert.throws(() => rt.update(id, { model: 'new' }), { code: 'BUSY' });
  assert.throws(() => rt.fork(id), { code: 'BUSY' });
  await assert.rejects(rt.resolve(id, 'wrong', 'allow'), { code: 'APPROVAL_MISMATCH' });
  close(rt);
  if (process.platform !== 'win32') {
    assert.equal(statSync(database).mode & 0o777, 0o600);
  }
  const next = connect();
  assert.equal(next.get(id).pending.id, approval);
  const finished = await next.resolve(id, approval, 'allow', { onEvent: (e) => events.push(e.type) });
  assert.equal(finished.turnId, r.turnId);
  assert.equal(finished.text, '4');
  assert.equal(finished.session.turns, 1);
  assert.equal(next.get(id).status, 'idle');
  assert.equal(next.history(id)[2].callId, 'a');
  await assert.rejects(next.resolve(id, approval, 'allow'), { code: 'APPROVAL_MISMATCH' });
  assert.deepEqual(executed, ['a']);
  const saved = next.events(id, 1);
  assert.deepEqual(
    events,
    saved.map((e) => e.type),
  );
  assert.deepEqual(
    saved.map((e) => e.sequence),
    events.map((_, i) => i + 2),
  );
  assert.deepEqual(await Array.fromAsync(next.watch(id, { after: 3 })), next.events(id, 3));
});
test('two database connections race for a pending approval', async (t) => {
  const { rt, id, connect, executed } = setup(t);
  const other = connect();
  const approval = (await rt.run(id, 'Double')).session.pending.id;
  const results = await Promise.allSettled([
    rt.resolve(id, approval, 'allow'),
    other.resolve(id, approval, 'allow'),
  ]);
  assert.deepEqual(results.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual(executed, ['a']);
  assert.equal(other.get(id).turns, 1);
});
test('a denial affects just the selected call and each later approval has its own ID', async (t) => {
  const { rt, id, executed } = setup(t, {
    model: ({ step, messages }) =>
      step === 1 ? { calls: [call('x'), call('y', 4)] } : { text: messages.at(-1).text },
  });
  const first = (await rt.run(id, 'double')).session.pending;
  const other = (await rt.resolve(id, first.id, 'deny')).session.pending;
  assert.notEqual(first.id, other.id);
  assert.deepEqual(executed, []);
  assert.equal((await rt.resolve(id, other.id, 'allow')).text, '8');
  assert.deepEqual(executed, ['y']);
  assert.equal(rt.history(id)[2].text, 'Tool call declined');
  assert.deepEqual(
    rt
      .events(id)
      .filter((e) => e.type === 'tool.completed')
      .map((e) => e.denied),
    [true, false],
  );
});
test('policy can escalate a pre-authorized tool and revoke access at resume', async (t) => {
  const { id, connect, executed } = setup(t, { tool: { permission: 'allow' } });
  const first = connect({ policy: () => 'ask' });
  const pending = (await first.run(id, 'test')).session.pending;
  const second = connect({ policy: () => 'deny' });
  const answer = await second.resolve(id, pending.id, 'allow');
  assert.equal(answer.text, 'Tool call declined');
  assert.deepEqual(executed, []);
});
test('a missing tool on restart leaves the approval recoverable', async (t) => {
  const { rt, id, connect } = setup(t);
  const {
    session: { pending },
  } = await rt.run(id, 'double');
  await assert.rejects(connect({ tools: [] }).resolve(id, pending.id, 'allow'), { code: 'TOOL_DENIED' });
  assert.equal(rt.get(id).pending.id, pending.id);
});
for (const [description, calls, code] of [
  ['invalid arguments', [call(), call('b', 1.5)], 'TOOL_INPUT'],
  ['duplicate call IDs', [call(), call()], 'PROTOCOL'],
  ['unknown tool', [call(), { ...call('b'), name: 'unavailable' }], 'TOOL_DENIED'],
  ['malformed input', [{ ...call(), arguments: null }], 'TOOL_INPUT'],
]) {
  test('validates the entire batch before execution with ' + description, async (t) => {
    const { rt, id, executed } = setup(t, { model: () => ({ calls }), tool: { permission: 'allow' } });
    await assert.rejects(rt.run(id, 'Go'), { code });
    assert.deepEqual(executed, []);
    assert.equal(rt.get(id).status, 'failed');
    assert.deepEqual(rt.history(id), []);
    assert.equal(rt.events(id).at(-1).type, 'turn.failed');
  });
}
test('switching preserves the original transcript while a fork grows independently', async (t) => {
  const { rt, id } = setup(t, { session: { harness: 'echo' } });
  await rt.run(id, 'first');
  const branch = rt.fork(id, { title: 'Review', harness: 'local' });
  assert.equal(branch.parentId, id);
  assert.equal(rt.history(branch.id).length, 2);
  rt.update(id, { harness: 'echo', model: 'new', title: 'Draft' });
  assert.equal((await rt.run(id, 'second')).text, 'second');
  assert.equal(rt.history(id).length, 4);
  assert.equal(rt.history(branch.id).length, 2);
  assert.equal(rt.list().length, 2);
  assert.equal(rt.get(id).model, 'new');
  assert.equal(rt.get(branch.id).title, 'Review');
});
test('connection interruption during a callback stops tool dispatch and preserves committed turns', async (t) => {
  const { rt, id, connect, executed } = setup(t, { tool: { permission: 'allow' } });
  const other = connect();
  await assert.rejects(
    rt.run(id, 'go', {
      onEvent: (e) => {
        if (e.type === 'tool.started') {
          other.interrupt(id);
        }
      },
    }),
    { code: 'CONFLICT' },
  );
  assert.deepEqual(executed, []);
  assert.equal(rt.get(id).status, 'cancelled');
  assert.equal(rt.events(id).at(-1).type, 'turn.cancelled');
  assert.deepEqual(rt.history(id), []);
  rt.update(id, { harness: 'echo' });
  assert.equal((await rt.run(id, 'ok')).text, 'ok');
  assert.equal(rt.history(id).length, 2);
});
test('interrupt wakes a stuck callback and releases a session for the next turn', async (t) => {
  const started = Promise.withResolvers();
  const { rt, id } = setup(t, {
    model: () => {
      started.resolve();
      return new Promise(() => {});
    },
  });
  const running = rt.run(id, 'pending');
  await started.promise;
  await assert.rejects(rt.run(id, 'also pending'), { code: 'BUSY' });
  assert.throws(() => rt.close(), { code: 'BUSY' });
  rt.interrupt(id);
  await assert.rejects(running, { code: 'CANCELLED' });
  assert.equal(rt.interrupt(id).status, 'cancelled');
  rt.update(id, { harness: 'echo' });
  await rt.run(id, 'ok');
});
test('watch notices changes made on another connection and supports explicit cancellation', async (t) => {
  const { rt, id, connect } = setup(t, { session: { harness: 'echo' } });
  const ctrl = new AbortController();
  const it = rt.watch(id, { after: 1, follow: true, pollMs: 1, signal: ctrl.signal });
  const first = it.next();
  await connect().run(id, 'once');
  assert.equal((await first).value.type, 'turn.started');
  ctrl.abort();
  await assert.rejects(it.next(), { name: 'AbortError' });
});
test('a pre-aborted turn has no side effects', async (t) => {
  const { rt, id } = setup(t);
  await assert.rejects(rt.run(id, 'go', { signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.equal(rt.events(id).length, 1);
  assert.equal(rt.get(id).status, 'idle');
});
test('every model step sees a private copy of history and tool definitions', async (t) => {
  const { rt, id } = setup(t, {
    model: ({ messages, tools }) => {
      messages[0].text = 'changed';
      tools[0].parameters.type = 'string';
      return { text: 'done' };
    },
  });
  await rt.run(id, 'original');
  assert.equal(rt.history(id)[0].text, 'original');
});
test('cost and token budgets follow the session across restarts, including failed turns', async (t) => {
  let steps = 0;
  const { rt, id, connect, executed } = setup(t, {
    session: { limits: { maxCostMicros: 8, maxTokens: 21 } },
    model: ({ remainingCostMicros, remainingTokens }) => {
      assert.equal(remainingCostMicros, 8 - steps * 5);
      assert.equal(remainingTokens, 21 - steps * 7);
      steps++;
      return {
        usage: { inputTokens: 5, outputTokens: 2, costMicros: 5 },
        text: 'ok',
        calls: steps === 1 ? [] : [call()],
      };
    },
  });
  await rt.run(id, 'first');
  const other = connect();
  await assert.rejects(other.run(id, 'second'), { code: 'LIMIT' });
  assert.equal(other.get(id).usage.costMicros, 10);
  assert.equal(rt.history(id).length, 2);
  assert.deepEqual(executed, []);
  await assert.rejects(rt.run(id, 'third'), { code: 'LIMIT' });
  assert.equal(steps, 2);
});
for (const [limit, model] of [
  [{ maxTokens: 1 }, () => ({ text: 'hello', usage: { inputTokens: 1, outputTokens: 1 } })],
  [{ maxTokens: 10 }, () => ({ text: 'unmetered' })],
  [{ maxCostMicros: 10 }, () => ({ text: 'no price', usage: { inputTokens: 1, outputTokens: 1 } })],
  [{ maxCalls: 0 }, () => ({ calls: [call()] })],
  [{ maxSteps: 1 }, () => ({ calls: [call()] })],
]) {
  test('enforces ' + JSON.stringify(limit), async (t) => {
    const { rt, id } = setup(t, { session: { limits: limit }, model, tool: { permission: 'allow' } });
    await assert.rejects(rt.run(id, 'go'), { code: 'LIMIT' });
    assert.equal(rt.get(id).turns, 0);
  });
}
test('validates settings, event cursors and IDs before writing', (t) => {
  const { rt, id } = setup(t);
  for (const patch of [
    { limits: { maxTokens: -1 } },
    { limits: { other: 1 } },
    { tools: ['double', 'double'] },
    { harness: 'missing' },
    { status: 'idle' },
  ]) {
    assert.throws(() => rt.update(id, patch), { code: 'INVALID_INPUT' });
  }
  assert.equal(rt.events(id).length, 1);
  assert.throws(() => rt.events(id, -1), { code: 'INVALID_INPUT' });
  assert.throws(() => rt.get('missing'), { code: 'NOT_FOUND' });
});
test('launcher supports both layouts and rejects ignored policies and aliases', () => {
  const a = parseLauncher(
    'name: writer\nexecutor: {harness: chat, model: small}\nprompt: |\n  Report totals.',
  );
  assert.equal(a.model, 'small');
  assert.equal(a.prompt, 'Report totals.\n');
  const b = parseLauncher(
    'spec_version: 1\nname: lookup\nexecutor: {type: omnigent, config: {harness: ollama}}\nlocal: {tools: [read], limits: {maxSteps: 2}}',
  );
  assert.deepEqual(b.tools, ['read']);
  assert.equal(b.limits.maxSteps, 2);
  for (const source of [
    'name: one\nname: two',
    'name: hello\nexecutor: {harness: chat}\nguardrails: {}',
    'name: &ref same\nexecutor: {harness: *ref}',
    'name: hi\nexecutor: {harness: chat}\nlocal: {limits: {maxSteps: 0}}',
  ]) {
    assert.throws(() => parseLauncher(source));
  }
});
test('large streamed replies replay across cursor page boundaries', async (t) => {
  const rt = new Runtime({
    harnesses: {
      stream: async function* () {
        for (let i = 0; i < 1020; i++) {
          yield { text: String(i % 10) };
        }
      },
    },
  });
  t.after(() => rt.close());
  const { id } = rt.create({ harness: 'stream' });
  const result = await rt.run(id, 'stream');
  assert.equal(rt.events(id).length, 1000);
  const events = await Array.fromAsync(rt.watch(id));
  assert.equal(events.at(-1).type, 'turn.completed');
  assert.equal(
    events
      .filter((e) => e.type === 'response.output_text.delta')
      .map((e) => e.delta)
      .join(''),
    result.text,
  );
  assert.equal(events.length, events.at(-1).sequence);
});
test('a failed tool preserves the audited request and allows a clean retry', async (t) => {
  const { rt, id } = setup(t, {
    tool: {
      permission: 'allow',
      execute() {
        throw new Error('Inventory unavailable');
      },
    },
  });
  await assert.rejects(rt.run(id, 'count'), /Inventory unavailable/);
  assert.deepEqual(rt.history(id), []);
  assert.equal(rt.events(id).at(-2).type, 'tool.started');
  assert.equal(rt.get(id).lastError, 'Inventory unavailable');
  rt.update(id, { harness: 'echo' });
  assert.equal((await rt.run(id, 'retry')).session.lastError, undefined);
});
