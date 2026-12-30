import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Runtime, ollama, chatCompletions } from 'omnigent-typescript';

function chunks(input, type = 'text/event-stream') {
  const bytes = new TextEncoder().encode(input);
  let pos = 0;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (pos === bytes.length) {
          controller.close();
        } else {
          controller.enqueue(bytes.subarray(pos, pos + 1));
          pos++;
        }
      },
    }),
    { headers: { 'content-type': type } },
  );
}
const chat = (...events) =>
  chunks(
    events.map((x) => 'data: ' + (typeof x === 'string' ? x : JSON.stringify(x)) + '\r\n\r\n').join(''),
  );
const choice = (delta, reason = null) => ({ choices: [{ index: 0, delta, finish_reason: reason }] });
const counts = { choices: [], usage: { prompt_tokens: 13, completion_tokens: 4 } };

function build(t, provider, limits = {}) {
  const calls = [];
  const rt = new Runtime({
    harnesses: { provider },
    tools: [
      {
        name: 'lookup',
        description: 'Read a city',
        permission: 'allow',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        execute: (args) => {
          calls.push(args.city);
          return 'found ' + args.city;
        },
      },
    ],
  });
  t.after(() => rt.close());
  return {
    rt,
    calls,
    id: rt.create({ harness: 'provider', model: 'custom', prompt: 'Research', tools: ['lookup'], limits })
      .id,
  };
}
test('chat streaming preserves fragmented parallel calls, Unicode and token usage', async (t) => {
  const seen = [];
  const provider = chatCompletions({
    baseUrl: 'http://example.invalid/chat/v1/',
    apiKey: 'local',
    temperature: 0,
    prices: { input: 1, output: 2 },
    fetch: async (url, init) => {
      assert.equal(url, 'http://example.invalid/chat/v1/chat/completions');
      assert.equal(init.headers.get('authorization'), 'Bearer local');
      assert.equal(init.redirect, 'error');
      const body = JSON.parse(init.body);
      seen.push(body);
      if (seen.length === 1) {
        return chat(
          choice({
            tool_calls: [
              { index: 1, id: 'b', function: { name: 'look', arguments: '{"city":"Mon' } },
              { index: 0, id: 'a', function: { name: 'lookup', arguments: '{"city":"東京"}' } },
            ],
          }),
          choice(
            { tool_calls: [{ index: 1, function: { name: 'up', arguments: 'tréal"}' } }] },
            'tool_calls',
          ),
          counts,
          '[DONE]',
        );
      }
      return chat(choice({ content: 'Two ' }), choice({ content: 'cities 🐈' }, 'stop'), counts, '[DONE]');
    },
  });
  const { rt, id, calls } = build(t, provider, { maxTokens: 80, maxCostMicros: 50 });
  const result = await rt.run(id, 'Find both');
  assert.equal(result.text, 'Two cities 🐈');
  assert.deepEqual(result.session.usage, { inputTokens: 26, outputTokens: 8, costMicros: 42 });
  assert.deepEqual(calls, ['東京', 'Montréal']);
  assert.equal(seen[1].max_tokens, 14);
  assert.equal(seen[1].messages[0].role, 'system');
  assert.deepEqual(
    seen[1].messages.slice(-2).map((m) => m.tool_call_id),
    ['a', 'b'],
  );
  assert.equal(seen[1].messages[2].tool_calls[1].function.arguments, '{"city":"Montréal"}');
});
test('Ollama reads newline-delimited tool calls and an unterminated final line', async (t) => {
  const messages = [];
  const provider = ollama({
    baseUrl: 'http://example.invalid',
    fetch: async (url, init) => {
      assert.equal(url, 'http://example.invalid/api/chat');
      assert.equal(init.headers.has('authorization'), false);
      const body = JSON.parse(init.body);
      messages.push(body.messages);
      const response =
        messages.length === 1
          ? { tool_calls: [{ function: { name: 'lookup', arguments: { city: 'Bern' } } }] }
          : { content: 'Bern' };
      return chunks(
        JSON.stringify({ message: response, done: false }) +
          '\n' +
          JSON.stringify({ done: true, prompt_eval_count: 2, eval_count: 1 }),
        'application/x-ndjson',
      );
    },
  });
  const { rt, id, calls } = build(t, provider);
  assert.equal((await rt.run(id, 'city')).text, 'Bern');
  assert.equal(messages[1].at(-1).tool_name, 'lookup');
  assert.deepEqual(calls, ['Bern']);
});
for (const [name, response, code] of [
  ['missing sentinel', () => chat(choice({ content: 'partial' })), 'PROTOCOL'],
  ['malformed frame', () => chat('{', '[DONE]'), 'PROTOCOL'],
  [
    'truncated tool call',
    () =>
      chat(
        choice({ tool_calls: [{ index: 0, id: 'a', function: { name: 'lookup', arguments: '{' } }] }),
        '[DONE]',
      ),
    'PROTOCOL',
  ],
  [
    'refused request',
    () => Response.json({ error: { message: 'provider unavailable' } }, { status: 503 }),
    'HTTP',
  ],
  ['limit finish', () => chat(choice({ content: 'partial' }, 'length'), '[DONE]'), 'LIMIT'],
  ['error event', () => chat({ error: { message: 'failed' } }), 'TURN_FAILED'],
  ['invalid content type', () => Response.json({ text: 'oops' }), 'PROTOCOL'],
  ['empty reply', () => chat('[DONE]'), 'PROTOCOL'],
]) {
  test('chat rejects ' + name + ' before a tool runs', async (t) => {
    const { rt, id, calls } = build(t, chatCompletions({ fetch: response }));
    await assert.rejects(rt.run(id, 'go'), { code });
    assert.deepEqual(rt.history(id), []);
    assert.equal(calls.length, 0);
  });
}
test('Ollama reports a broken connection as an incomplete turn', async (t) => {
  const { rt, id } = build(t, ollama({ fetch: () => new Response('{"message":{"content":"partial"}}\n') }));
  await assert.rejects(rt.run(id, 'go'), { code: 'PROTOCOL' });
});
test('custom gateways get only explicitly configured headers', async (t) => {
  const { rt, id } = build(
    t,
    chatCompletions({
      baseUrl: 'http://example.invalid/gateway',
      fetch: (url, init) => {
        assert.equal(init.headers.get('authorization'), null);
        return chat(choice({ content: 'ok' }), '[DONE]');
      },
    }),
  );
  await rt.run(id, 'go');
  assert.throws(() => ollama({ baseUrl: 'file:///tmp/model' }), { code: 'INVALID_INPUT' });
  assert.throws(() => chatCompletions({ baseUrl: 'https://example.invalid/?x=y' }), {
    code: 'INVALID_INPUT',
  });
});
test('a cost budget needs a price before the first provider request', async (t) => {
  let sent = false;
  const { rt, id } = build(
    t,
    chatCompletions({
      fetch: () => {
        sent = true;
        return chat('[DONE]');
      },
    }),
    { maxCostMicros: 1 },
  );
  await assert.rejects(rt.run(id, 'go'), { code: 'LIMIT' });
  assert.equal(sent, false);
});
test('usage survives a lost terminal frame', async (t) => {
  const { rt, id } = build(
    t,
    chatCompletions({ fetch: () => chat(choice({ content: 'partial' }), counts) }),
  );
  await assert.rejects(rt.run(id, 'go'), { code: 'PROTOCOL' });
  assert.equal(rt.get(id).usage.outputTokens, 4);
});
test('both providers charge a length-limited reply without dispatching partial tool calls', async (t) => {
  const chatProvider = chatCompletions({
    fetch: () => chat(choice({ content: 'partial' }, 'length'), counts, '[DONE]'),
  });
  const native = ollama({
    fetch: () =>
      new Response(
        JSON.stringify({
          message: { content: 'partial' },
          done: true,
          done_reason: 'length',
          prompt_eval_count: 13,
          eval_count: 4,
        }),
      ),
  });
  for (const provider of [chatProvider, native]) {
    const { rt, id, calls } = build(t, provider);
    await assert.rejects(rt.run(id, 'go'), { code: 'LIMIT' });
    assert.equal(rt.get(id).usage.outputTokens, 4);
    assert.deepEqual(calls, []);
    assert.deepEqual(rt.history(id), []);
  }
});
test('a single-call budget hides tools and tool choice from the follow-up request', async (t) => {
  let n = 0;
  const provider = chatCompletions({
    toolChoice: { name: 'lookup' },
    parallelToolCalls: false,
    fetch: async (_, init) => {
      const body = JSON.parse(init.body);
      if (n++ === 0) {
        assert.deepEqual(body.tool_choice, { type: 'function', function: { name: 'lookup' } });
        assert.equal(body.parallel_tool_calls, false);
        return chat(
          choice(
            {
              tool_calls: [
                { index: 0, id: 'c', function: { name: 'lookup', arguments: '{"city":"Lima"}' } },
              ],
            },
            'tool_calls',
          ),
          '[DONE]',
        );
      }
      for (const key of ['tool_choice', 'tools', 'parallel_tool_calls']) {
        assert.ok(!Object.hasOwn(body, key));
      }
      assert.equal(body.messages.at(-1).content, 'found Lima');
      return chat(choice({ content: 'Lima' }), '[DONE]');
    },
  });
  const { rt, id, calls } = build(t, provider, { maxCalls: 1 });
  assert.equal((await rt.run(id, 'go')).text, 'Lima');
  assert.deepEqual(calls, ['Lima']);
});
