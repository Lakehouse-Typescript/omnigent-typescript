import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { OmnigentClient } from 'omnigent-typescript/client';

const snapshot = { id: 'one', agent_id: 'register', created_at: 1, status: 'idle', title: 'Store' };
const base = 'http://example.invalid';
const reg = { name: 'Counter', id: 'register' };
const list = (data) => ({
  object: 'list',
  data,
  has_more: false,
  first_id: data[0]?.id ?? null,
  last_id: data.at(-1)?.id ?? null,
});
const note = {
  id: 'n',
  position: 0,
  kind: 'note',
  author: { type: 'user' },
  content: { body: 'Start' },
  created_at: 123,
};
const file = {
  id: 'doc',
  type: 'file',
  name: 'brief.txt',
  metadata: { filename: 'brief.txt', bytes: 3, created_at: 321 },
};
const frame = (event) => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n';
const initial = frame({ type: 'session.heartbeat' });
const reply =
  frame({ type: 'response.output_text.delta', delta: '24' }) +
  frame({ type: 'response.completed', response: { output: [] } });

test('server resource requests preserve methods, query flags, pagination and idempotency', async () => {
  const requests = [];
  const answers = [
    snapshot,
    { ...snapshot, title: 'New' },
    { ...snapshot, id: 'fork' },
    snapshot,
    list([snapshot]),
    list([reg]),
    reg,
    list([{ ...snapshot, parent_session_id: 'p' }]),
    note,
    list([note]),
    null,
  ];
  const api = new OmnigentClient({
    baseUrl: base,
    fetch: async (url, init) => {
      requests.push([init.method, url.pathname + url.search, init.body && JSON.parse(init.body)]);
      const answer = answers.shift();
      return answer ? Response.json(answer) : new Response(null, { status: 204 });
    },
  });
  const s = api.sessions;
  const create = {
    agent_id: 'register',
    labels: { shop: 'north' },
    initial_input: {
      type: 'message',
      data: { role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
    },
  };
  assert.equal((await s.create(create)).id, 'one');
  assert.equal((await s.update('one', { title: 'New' })).title, 'New');
  assert.equal((await s.fork('one', { title: 'Review' })).id, 'fork');
  assert.equal((await s.get('one', { include_usage: false })).id, 'one');
  assert.deepEqual(await Array.fromAsync(s.iterate({ order: 'asc', limit: 2 })), [snapshot]);
  assert.deepEqual((await api.registrations({ scope: 'user' })).data, [reg]);
  assert.deepEqual(await api.registration('register'), reg);
  assert.equal((await s.children('p', { descendants: true })).data[0].parent_session_id, 'p');
  const body = { kind: 'note', content: note.content, idempotency_key: 'req1' };
  assert.deepEqual(await s.append('one', body), note);
  assert.deepEqual((await s.journal('one', { kind: 'note' })).data, [note]);
  await s.delete('fork');
  assert.equal(answers.length, 0);
  assert.deepEqual(requests, [
    ['POST', '/v1/sessions', create],
    ['PATCH', '/v1/sessions/one', { title: 'New' }],
    ['POST', '/v1/sessions/one/fork', { title: 'Review' }],
    ['GET', '/v1/sessions/one?include_usage=false', undefined],
    ['GET', '/v1/sessions?order=asc&limit=2', undefined],
    ['GET', '/v1/agents?scope=user', undefined],
    ['GET', '/v1/agents/register', undefined],
    ['GET', '/v1/sessions/p/child_sessions?descendants=true', undefined],
    ['POST', '/v1/sessions/one/journal', body],
    ['GET', '/v1/sessions/one/journal?kind=note', undefined],
    ['DELETE', '/v1/sessions/fork', undefined],
  ]);
});
test('file metadata normalization, content streams, and upload and delete methods', async () => {
  let deleted = false;
  const api = new OmnigentClient({
    fetch: async (url, init) => {
      assert.ok(url.pathname.startsWith('/v1/sessions/s/resources/files'));
      if (init.method === 'DELETE') {
        deleted = true;
        return new Response(null, { status: 204 });
      }
      if (init.method === 'POST') {
        assert.equal(init.body.get('file').name, 'brief.txt');
        assert.equal(await init.body.get('file').text(), 'ABC');
        return Response.json(file);
      }
      if (url.pathname.endsWith('/content')) {
        return new Response('ABC');
      }
      return Response.json(url.pathname.endsWith('/files') ? list([file]) : file);
    },
  });
  const { files } = api.sessions;
  const saved = await files.upload('s', 'brief.txt', new Blob(['ABC']));
  assert.deepEqual(saved, { id: 'doc', ...file.metadata });
  assert.deepEqual((await files.list('s')).data, [saved]);
  assert.deepEqual(await files.get('s', 'doc'), saved);
  assert.equal(await new Response(await files.content('s', 'doc')).text(), 'ABC');
  await files.delete('s', 'doc');
  assert.ok(deleted);
  await assert.rejects(files.upload('s', 'folder/file.txt', new Blob()), { code: 'INVALID_INPUT' });
});
test('malformed server snapshots, errors and files surface as typed errors', async () => {
  const invalid = new OmnigentClient({ fetch: async () => Response.json({}) });
  await assert.rejects(invalid.sessions.get('id'), { code: 'PROTOCOL' });
  await assert.rejects(invalid.sessions.files.get('id', 'f'), { code: 'PROTOCOL' });
  await assert.rejects(invalid.sessions.journal('id'), { code: 'PROTOCOL' });
  const plain = new OmnigentClient({ fetch: async () => new Response('Back later', { status: 502 }) });
  await assert.rejects(plain.sessions.get('id'), { status: 502, body: 'Back later' });
  const empty = new OmnigentClient({ fetch: async () => new Response(null, { status: 204 }) });
  await assert.rejects(empty.sessions.get('id'), { code: 'PROTOCOL' });
});
test('remote CLI reads, follows and controls one session on loopback', async (t) => {
  const calls = [];
  let subscriber;
  let watch = true;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, base);
    let text = '';
    for await (const chunk of req) {
      text += chunk;
    }
    const payload = text ? JSON.parse(text) : null;
    calls.push([url.pathname, payload]);
    const respond = (value) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(value));
    };
    switch (url.pathname) {
      case '/health':
        respond({ status: 'ok' });
        return;
      case '/api/version':
        respond({ version: '0.27.0' });
        return;
      case '/v1/agents':
        respond(list([reg]));
        return;
      case '/v1/sessions':
        respond(req.method === 'POST' ? snapshot : list([snapshot]));
        return;
      case '/v1/sessions/one':
        respond(snapshot);
        return;
      case '/v1/sessions/one/fork':
        respond({ ...snapshot, id: 'two' });
        return;
      case '/v1/sessions/one/items':
        respond(list([{ id: 'msg', type: 'message' }]));
        return;
      case '/v1/sessions/one/journal':
        respond(list([note]));
        return;
      case '/v1/sessions/one/stream':
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(initial);
        if (watch) {
          watch = false;
          res.end('data: [DONE]\n\n');
        } else {
          subscriber = res;
        }
        return;
      case '/v1/sessions/one/events':
        if (payload.type === 'message') {
          subscriber.end(reply + 'data: [DONE]\n\n');
          respond({ queued: true });
          return;
        }
        respond({ queued: false });
        return;
      case '/v1/sessions/one/elicitations/e/resolve':
        respond({ queued: false });
        return;
      default:
        res.writeHead(404);
        res.end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  const invoke = async (...args) =>
    (
      await promisify(execFile)(
        process.execPath,
        ['dist/cli.js', 'remote', ...args, '--server', url, '--timeout', '5000'],
        { timeout: 12000 },
      )
    ).stdout.trim();
  const json = async (...args) => JSON.parse(await invoke(...args));
  assert.equal((await json('health')).version, '0.27.0');
  assert.equal((await json('catalog')).data[0].id, 'register');
  assert.equal((await json('create', 'register', '--title', 'Store')).id, 'one');
  assert.equal((await json('list')).data[0].title, 'Store');
  assert.equal((await json('show', 'one')).status, 'idle');
  assert.equal((await json('history', 'one')).id, 'msg');
  assert.equal((await json('journal', 'one')).data[0].content.body, 'Start');
  assert.equal((await json('watch', 'one')).type, 'session.heartbeat');
  assert.equal(await invoke('run', 'one', 'Count'), '24');
  assert.equal((await json('run', 'one', 'Count', '--json')).text, '24');
  assert.match(await invoke('run', 'one', 'Count', '--stream'), /response.completed/);
  assert.equal((await json('fork', 'one')).id, 'two');
  assert.equal((await json('interrupt', 'one')).queued, false);
  await invoke('approve', 'one', 'e');
  await invoke('deny', 'one', 'e');
  assert.deepEqual(
    calls.slice(-2).map(([, body]) => body.action),
    ['accept', 'decline'],
  );
});
