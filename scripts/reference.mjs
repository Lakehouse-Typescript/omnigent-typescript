import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OmnigentClient, HttpError } from 'omnigent-typescript/client';

async function localPort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}
async function verify(client) {
  const { sessions } = client;
  const catalog = await client.registrations({ limit: 100 });
  const reg = catalog.data.find((row) => row.name === 'inventory');
  assert.ok(reg);
  assert.equal((await client.registration(reg.id)).name, 'inventory');
  const a = await sessions.create({ agent_id: reg.id, title: 'First', labels: { test: 'reference' } });
  assert.equal((await sessions.get(a.id)).labels.test, 'reference');
  assert.equal((await sessions.update(a.id, { title: 'Updated' })).title, 'Updated');
  const b = await sessions.fork(a.id, { title: 'Fork' });
  const all = await Array.fromAsync(sessions.iterate({ limit: 1, agent_id: reg.id }));
  assert.deepEqual(all.map((s) => s.id).sort(), [a.id, b.id].sort());
  assert.equal((await sessions.children(a.id)).data.length, 0);
  assert.deepEqual(await Array.fromAsync(sessions.history(b.id)), []);
  assert.equal((await sessions.journal(a.id)).data.length, 0);
  await assert.rejects(
    sessions.append(a.id, { kind: 'note', idempotency_key: 'ref1', content: { body: 'Example' } }),
    (e) => e instanceof HttpError && e.status === 403,
  );
  const bytes = new TextEncoder().encode('Zürich,東京,24');
  const f = await sessions.files.upload(a.id, 'samples.txt', new Blob([bytes], { type: 'text/plain' }));
  assert.equal(f.bytes, bytes.length);
  assert.equal((await sessions.files.get(a.id, f.id)).filename, 'samples.txt');
  assert.equal((await sessions.files.list(a.id)).data[0].id, f.id);
  const contents = await sessions.files.content(a.id, f.id);
  assert.deepEqual(new Uint8Array(await new Response(contents).arrayBuffer()), bytes);
  await sessions.files.delete(a.id, f.id);
  assert.equal((await sessions.files.list(a.id)).data.length, 0);
  const events = sessions.stream(a.id, { timeoutMs: 10000 });
  try {
    assert.equal((await events.next()).value.type, 'session.heartbeat');
    assert.equal((await sessions.interrupt(a.id)).queued, false);
    let interrupted = false;
    for await (const event of events) {
      if (event.type === 'session.interrupted') {
        interrupted = true;
        break;
      }
    }
    assert.ok(interrupted);
  } finally {
    await events.return();
  }
  await sessions.delete(b.id);
  await sessions.delete(a.id);
  await assert.rejects(sessions.get(a.id), (e) => e instanceof HttpError && e.status === 404);
  console.log(
    'Omnigent',
    await client.version(),
    'verified catalog, sessions, cursor paging, forks, journals, file bytes, live interrupts and deletion',
  );
}
const home = await mkdtemp(join(tmpdir(), 'omni-reference-'));
let child;
let logs = '';
try {
  const port = await localPort();
  const fixture = join(home, 'inventory');
  await mkdir(fixture);
  await writeFile(
    join(fixture, 'config.yaml'),
    [
      'spec_version: 1',
      'name: inventory',
      'description: Local inventory example',
      'executor:',
      '  type: omnigent',
      '  config:',
      '    harness: claude-sdk',
      'prompt: Report the total.',
      '',
    ].join('\n'),
  );
  child = spawn(
    process.env.OMNIGENT_CLI ?? 'omnigent',
    ['server', '--no-open', '--host', '127.0.0.1', '--port', String(port), '--agent', fixture],
    {
      cwd: home,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        DO_NOT_TRACK: '1',
        OMNIGENT_DISABLE_TELEMETRY: 'true',
        OMNIGENT_AUTH_PROVIDER: 'header',
        OMNIGENT_LOCAL_SINGLE_USER: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const record = (b) => {
    logs = (logs + b.toString()).slice(-4000);
  };
  child.stdout.on('data', record);
  child.stderr.on('data', record);
  await once(child, 'spawn');
  const client = new OmnigentClient({ baseUrl: 'http://127.0.0.1:' + port, timeoutMs: 10000 });
  const end = Date.now() + 90000;
  while ((await client.health({ timeoutMs: 1000 }).catch(() => null)) !== 'ok') {
    assert.ok(child.exitCode === null && Date.now() < end, 'Waiting for local server');
    await delay(150);
  }
  await verify(client);
} catch (e) {
  console.error(logs);
  throw e;
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 8000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
  await rm(home, { recursive: true, force: true });
}
