import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { OmnigentClient, decodeEvents, message, HttpError } from 'omnigent-typescript/client';

const asEvent = (data) => 'event: ' + data.type + '\ndata: ' + JSON.stringify(data) + '\n\n';
const sse = (...events) =>
  new Response(events.map(asEvent).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
const heartbeat = { type: 'session.heartbeat' };
const completed = { type: 'response.completed', response: { id: 'resp', output: [] } };
const delta = (text) => ({ type: 'response.output_text.delta', delta: text });
const item = (content) => ({
  type: 'response.output_item.done',
  item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }] },
});
const page = (data, has_more = false) =>
  Response.json({
    object: 'list',
    data,
    has_more,
    first_id: data[0]?.id ?? null,
    last_id: data.at(-1)?.id ?? null,
  });

test('SSE parses byte-sized chunks, UTF-8, CR/LF, keepalives, multiline data and future types', async () => {
  const encoder = new TextEncoder();
  const text =
    '\ufeff: hello\r\nevent: response.output_text.delta\rdata: {"delta":\rdata: "Zürich 🌃"}\r\n\r\n' +
    'data: {"type":"future.feature","nested":{"ok":true}}\n\ndata: [DONE]\n\n' +
    'data: nope\n\n';
  const body = new ReadableStream({
    start(controller) {
      for (const b of encoder.encode(text)) {
        controller.enqueue(Uint8Array.of(b));
      }
      controller.close();
    },
  });
  assert.deepEqual(await Array.fromAsync(decodeEvents(body)), [
    delta('Zürich 🌃'),
    { type: 'future.feature', nested: { ok: true } },
  ]);
});
for (const text of [
  'data: {\n\n',
  'data: {}\n\n',
  'event: foo\ndata: {"type":"bar"}\n\n',
  'data: {"type":"test"}\n',
  'event: response.output_text.delta\ndata: {}\n\n',
]) {
  test('stream rejects malformed data ' + JSON.stringify(text), async () => {
    await assert.rejects(Array.fromAsync(decodeEvents(new Response(text).body)), { code: 'PROTOCOL' });
  });
}

test('subscribes before posting, dispatches each client tool and approval once and closes promptly', async (t) => {
  const requests = [];
  let stream;
  const closed = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      stream = res;
      req.on('close', closed.resolve);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(asEvent(heartbeat));
      return;
    }
    let data = '';
    for await (const chunk of req) {
      data += chunk;
    }
    const body = JSON.parse(data);
    requests.push({ url: req.url, body });
    if (body.type === 'message') {
      const call = {
        type: 'response.output_item.done',
        item: {
          type: 'function_call',
          status: 'action_required',
          name: 'lookup',
          arguments: '{"count":2}',
          call_id: 'x',
        },
      };
      stream.write(
        asEvent({ ...call, item: { ...call.item, status: 'completed', call_id: 'server' } }) +
          asEvent(call) +
          asEvent(call),
      );
    } else if (body.type === 'function_call_output') {
      const ask = {
        type: 'response.elicitation_request',
        elicitation_id: 'a b',
        params: { message: 'Proceed?' },
      };
      stream.write(asEvent(ask) + asEvent(ask));
    } else {
      stream.write(
        asEvent(delta('東京 ')) + asEvent(delta('🌃')) + asEvent(item('東京 🌃')) + asEvent(completed),
      );
    }
    res.writeHead(202, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ queued: body.type === 'message' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const client = new OmnigentClient({ baseUrl: 'http://127.0.0.1:' + server.address().port + '/prefix/' });
  let calls = 0,
    decisions = 0;
  const result = await client.sessions.query('s1', 'Count', {
    timeoutMs: 5000,
    onTool: ({ name, arguments: args }) => {
      assert.equal(name, 'lookup');
      calls++;
      return String(args.count * 2);
    },
    onElicitation: (id, params) => {
      decisions++;
      assert.equal(id, 'a b');
      assert.equal(params.message, 'Proceed?');
      return { action: 'accept' };
    },
  });
  assert.equal(result.text, '東京 🌃');
  assert.equal(calls, 1);
  assert.equal(decisions, 1);
  assert.deepEqual(requests, [
    {
      url: '/prefix/v1/sessions/s1/events',
      body: { type: 'message', data: { role: 'user', content: [{ type: 'input_text', text: 'Count' }] } },
    },
    {
      url: '/prefix/v1/sessions/s1/events',
      body: { type: 'function_call_output', data: { call_id: 'x', output: '4' } },
    },
    { url: '/prefix/v1/sessions/s1/elicitations/a%20b/resolve', body: { action: 'accept' } },
  ]);
  await closed.promise;
});
function fake(events, requests = []) {
  return new OmnigentClient({
    fetch: async (url, init) => {
      requests.push([url.pathname, init.method]);
      return init.method === 'POST' ? Response.json({ queued: true }) : sse(heartbeat, ...events);
    },
  });
}
test('query prefers streamed text, falls back to assistant items or a terminal snapshot', async () => {
  const output = [item('Snapshot').item];
  const end = { type: 'response.completed', response: { output } };
  for (const [events, expected] of [
    [[end], 'Snapshot'],
    [[item('A'), item('B'), end], 'AB'],
    [[delta('Text'), item('Text'), end], 'Text'],
  ]) {
    assert.equal((await fake(events).sessions.query('s', 'x')).text, expected);
  }
});
for (const [events, code] of [
  [[delta('partial')], 'PROTOCOL'],
  [[{ type: 'response.cancelled' }], 'CANCELLED'],
  [[{ type: 'session.interrupted' }], 'CANCELLED'],
  [[{ type: 'session.status', status: 'failed', error: { message: 'failed launch' } }], 'TURN_FAILED'],
  [[{ type: 'response.incomplete' }], 'TURN_FAILED'],
  [[{ type: 'response.failed', response: { error: { message: 'failed' } } }], 'TURN_FAILED'],
  [[{ type: 'response.elicitation_request', elicitation_id: 'z', params: {} }], 'APPROVAL_MISMATCH'],
  [
    [{ type: 'response.output_item.done', item: { type: 'function_call', status: 'action_required' } }],
    'TOOL_DENIED',
  ],
]) {
  test('query reports ' + events[0].type + ' without repeating a message', async () => {
    const requests = [];
    await assert.rejects(fake(events, requests).sessions.query('s', 'go'), { code });
    assert.equal(requests.length, 2);
  });
}
test('concurrent input on the same client is rejected until an iterator closes', async () => {
  const { sessions } = fake([completed]);
  const stream = sessions.send('s', 'first');
  assert.equal((await stream.next()).value.type, 'session.heartbeat');
  await assert.rejects(sessions.query('s', 'second'), { code: 'BUSY' });
  await stream.return();
  assert.equal((await sessions.query('s', 'third')).text, '');
});
test('a quiet server receives input after the readiness deadline', async () => {
  let stream;
  const c = new OmnigentClient({
    fetch: async (_, init) => {
      if (init.method === 'GET') {
        const body = new ReadableStream({
          start(ctrl) {
            stream = ctrl;
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      stream.enqueue(new TextEncoder().encode(asEvent(delta('ready')) + asEvent(completed)));
      return Response.json({ queued: true });
    },
  });
  assert.equal((await c.sessions.query('s', 'go', { readyTimeoutMs: 1 })).text, 'ready');
});
test('a broken subscription prevents sending input', async () => {
  let count = 0;
  const client = new OmnigentClient({
    fetch: () => {
      count++;
      return sse();
    },
  });
  await assert.rejects(client.sessions.query('s', 'go'), { code: 'PROTOCOL' });
  assert.equal(count, 1);
});
test('remote controls preserve the URL prefix, wire shapes and custom headers', async () => {
  const seen = [];
  const c = new OmnigentClient({
    baseUrl: 'https://example.invalid/proxy/',
    headers: { 'x-test': 'ok' },
    fetch: async (url, init) => {
      assert.equal(init.headers.get('x-test'), 'ok');
      assert.equal(init.redirect, 'error');
      seen.push([url.pathname, JSON.parse(init.body)]);
      return Response.json({ queued: false });
    },
  });
  const input = [
    { type: 'input_text', text: 'hi' },
    { type: 'input_file', file_id: 'a' },
  ];
  assert.deepEqual(message(input).data.content, input);
  await c.sessions.postMessage('a b', input);
  await c.sessions.interrupt('a b');
  await c.sessions.compact('a b');
  await c.sessions.resolve('a b', 'r?', { action: 'decline' });
  assert.deepEqual(
    seen.map((x) => x[1]),
    [message(input), { type: 'interrupt', data: {} }, { type: 'compact', data: {} }, { action: 'decline' }],
  );
  assert.equal(seen.at(-1)[0], '/proxy/v1/sessions/a%20b/elicitations/r%3F/resolve');
  await assert.rejects(c.sessions.get('..'), { code: 'INVALID_INPUT' });
  await assert.rejects(c.sessions.postMessage('a', ''), { code: 'INVALID_INPUT' });
});
test('history iterates cursors, retains filters and detects stalled pagination', async () => {
  const seen = [];
  const c = new OmnigentClient({
    fetch: async (url) => {
      seen.push(url.searchParams.get('after'));
      assert.equal(url.searchParams.get('type'), 'message');
      return page([{ id: 'm' + seen.length, type: 'message' }], seen.length < 3);
    },
  });
  const rows = await Array.fromAsync(c.sessions.history('s', { limit: 1, type: 'message' }));
  assert.deepEqual(seen, [null, 'm1', 'm2']);
  assert.equal(rows.length, 3);
  const stuck = new OmnigentClient({ fetch: async () => page([{ id: 'same', type: 'message' }], true) });
  await assert.rejects(Array.fromAsync(stuck.sessions.history('s')), { code: 'PROTOCOL' });
  await assert.rejects(stuck.sessions.list({ before: 'a', after: 'b' }), { code: 'INVALID_INPUT' });
});
test('HTTP errors preserve status, request ID and structured details', async () => {
  const c = new OmnigentClient({
    fetch: async () =>
      Response.json(
        { error: { message: 'Stale cursor', code: 'stale_cursor' } },
        { status: 400, headers: { 'x-request-id': 't' } },
      ),
  });
  await assert.rejects(
    c.sessions.items('a'),
    (e) =>
      e instanceof HttpError &&
      e.status === 400 &&
      e.requestId === 't' &&
      e.body.error.code === 'stale_cursor',
  );
});
test('multipart bundle submission fetches the full snapshot', async () => {
  const c = new OmnigentClient({
    fetch: async (url, init) => {
      if (init.method === 'POST') {
        assert.equal(init.body.get('bundle').name, 'bundle.tar.gz');
        assert.equal(JSON.parse(init.body.get('metadata')).title, 'Entry');
        assert.ok(!init.headers.has('content-type'));
        return Response.json({ session_id: 's' });
      }
      assert.equal(url.pathname, '/v1/sessions/s');
      return Response.json({ id: 's', agent_id: 'x', status: 'idle', created_at: 1 });
    },
  });
  assert.equal((await c.sessions.uploadBundle(new Blob(['x']), { title: 'Entry' })).id, 's');
});
test('timeout aborts an open stream and releases the send lock', async (t) => {
  const server = createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(asEvent(heartbeat));
    } else {
      res.end('{"queued":true}');
    }
  }).listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await once(server, 'listening');
  const c = new OmnigentClient({ baseUrl: 'http://127.0.0.1:' + server.address().port });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(c.sessions.query('s', 'go', { timeoutMs: 80 }), (e) =>
      ['AbortError', 'TimeoutError'].includes(e.name),
    );
  }
});
