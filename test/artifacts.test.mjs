import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Runtime, artifact, defineTool } from 'omnigent-typescript';

const file = {
  uri: 'seaweedfs:///export/%E6%9D%B1%E4%BA%AC%20east.parquet',
  size: 512,
  eTag: '"f1a1-3"',
  rows: 4,
  format: 'parquet',
  sha256: 'd7'.repeat(32),
};
const call = (id) => ({ id, name: 'publish', arguments: { day: 12 } });

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'receipts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'runtime.sqlite');
}

function open(database, config = {}) {
  const tool = defineTool({
    name: 'publish',
    description: 'Publish a daily table',
    parameters: {
      type: 'object',
      properties: { day: { type: 'integer', minimum: config.minimum ?? 1 } },
      required: ['day'],
    },
    permission: config.permission,
    execute: config.execute ?? (() => artifact(file)),
  });
  return new Runtime({
    database,
    tools: [tool],
    harnesses: {
      daily:
        config.harness ??
        (({ step, messages }) => (step === 1 ? { calls: [call('a')] } : { text: messages.at(-1).text })),
    },
  });
}
function create(rt) {
  return rt.create({ harness: 'daily', tools: ['publish'] }).id;
}

test('constructs a compact, JSON-safe reference and checks all supplied fields', () => {
  const reference = artifact({ ...file, payload: Buffer.from('table') });
  assert.deepEqual(reference, { type: 'omnigent.artifact', ...file });
  assert.deepEqual(JSON.parse(JSON.stringify(reference)), reference);
  assert.deepEqual(artifact({ uri: 'file:///export', eTag: '"v1"', size: 0, rows: 0 }), {
    type: 'omnigent.artifact',
    uri: 'file:///export',
    eTag: '"v1"',
    size: 0,
    rows: 0,
  });
  for (const invalid of [
    { uri: 'relative' },
    { uri: 'data:text/plain,text' },
    { uri: 'seaweedfs:///a b' },
    { uri: false },
    { size: -1 },
    { size: Number.POSITIVE_INFINITY },
    { size: 2 ** 53 },
    { size: 0n },
    { rows: -1 },
    { rows: 0.5 },
    { rows: null },
    { rows: 1n },
    { eTag: '' },
    { eTag: '*' },
    { eTag: 'W/"old"' },
    { eTag: '1234' },
    { eTag: '"a", "b"' },
    { format: '' },
    { sha256: 'bad' },
    { sha256: 'z'.repeat(64) },
  ]) {
    assert.throws(() => artifact({ ...file, ...invalid }), { code: 'INVALID_INPUT' });
  }
});

test('approval survives an incompatible restart and each published file keeps its original tool identity', async (t) => {
  const database = setup(t);
  const first = open(database);
  const id = create(first);
  const { session, turnId } = await first.run(id, 'publish');
  assert.deepEqual(first.artifacts(id), []);
  const approvalId = session.pending.id;
  const pendingEvents = first.events(id);
  first.close();

  const changed = open(database, { minimum: 20 });
  await assert.rejects(changed.resolve(id, approvalId, 'allow'), { code: 'TOOL_INPUT' });
  assert.deepEqual(changed.get(id), session);
  assert.deepEqual(changed.events(id), pendingEvents);
  changed.close();

  const restored = open(database, {
    execute: (_, context) => {
      context.callId = 'overwritten';
      return artifact(file);
    },
  });
  const { text } = await restored.resolve(id, approvalId, 'allow');
  const expected = { ...artifact(file), name: 'publish', callId: 'a', sessionId: id, turnId };
  assert.deepEqual(JSON.parse(text), artifact(file));
  assert.deepEqual(restored.artifacts(id), [expected]);
  assert.deepEqual(restored.events(id).find((e) => e.type === 'tool.completed').artifact, expected);
  assert.equal(restored.history(id)[2].text, text);
  restored.close();

  const reader = open(database, { permission: 'allow' });
  t.after(() => reader.close());
  assert.deepEqual(reader.artifacts(id), [expected]);
  assert.throws(() => reader.artifacts('missing'), { code: 'NOT_FOUND' });
  const output = execFileSync(process.execPath, ['dist/cli.js', 'artifacts', id, '--database', database], {
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(output), [expected]);
  const snapshot = reader.fork(id).id;
  const second = await reader.run(id, 'next');
  assert.deepEqual(reader.artifacts(id), [expected, { ...expected, turnId: second.turnId }]);
  assert.deepEqual(reader.artifacts(snapshot), [expected]);
  const other = await reader.run(snapshot, 'branch');
  const history = [expected, { ...expected, sessionId: snapshot, turnId: other.turnId }];
  assert.deepEqual(reader.artifacts(snapshot), history);
  const branch = reader.fork(snapshot).id;
  reader.artifacts(branch)[0].uri = 'changed';
  assert.deepEqual(reader.artifacts(branch), history);
  assert.equal(reader.events(branch).length, 1);
});

test('a completed file remains discoverable after a process exits before the final response', (t) => {
  const database = setup(t);
  const program = `
    import { Runtime, artifact } from 'omnigent-typescript';
    const runtime = new Runtime({
      database: process.argv[1],
      tools: [{
        name: 'publish', description: 'export', permission: 'allow', parameters: { type: 'object' },
        execute: () => artifact(${JSON.stringify(file)}),
      }],
      harnesses: { daily: () => ({ calls: [${JSON.stringify(call('a'))}] }) },
    });
    const { id } = runtime.create({ harness: 'daily', tools: ['publish'] });
    await runtime.run(id, 'publish', { onEvent(event) { if (event.type === 'tool.completed') process.exit(74); } });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program, database], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(child.status, 74, child.stderr);
  const reader = open(database);
  t.after(() => reader.close());
  const [{ id, status }] = reader.list();
  assert.equal(status, 'running');
  const last = reader.events(id).at(-1);
  assert.equal(last.type, 'tool.completed');
  assert.equal(last.artifact.uri, file.uri);
  assert.deepEqual(reader.artifacts(id), [last.artifact]);
  reader.interrupt(id);
  assert.deepEqual(reader.history(id), []);
  assert.deepEqual(reader.artifacts(reader.fork(id).id), [last.artifact]);
});

test('publishes in call order and keeps plain text, declined calls and invalid references out of the index', async (t) => {
  const rt = open(setup(t), {
    harness: ({ step }) => (step === 1 ? { calls: ['a', 'b', 'c', 'd', 'e'].map(call) } : { text: 'ok' }),
    execute: (_, { callId }) => {
      if (callId === 'b') {
        return JSON.stringify(artifact(file));
      }
      if (callId === 'e') {
        return { ...artifact(file), size: -1 };
      }
      return artifact({ ...file, uri: file.uri + callId });
    },
  });
  t.after(() => rt.close());
  const id = create(rt);
  let result = await rt.run(id, 'export');
  for (const permission of ['allow', 'allow', 'deny', 'allow']) {
    result = await rt.resolve(id, result.session.pending.id, permission);
  }
  assert.deepEqual(
    rt.artifacts(id).map((r) => r.callId),
    ['a', 'd'],
  );
  await assert.rejects(rt.resolve(id, result.session.pending.id, 'allow'), { code: 'INVALID_INPUT' });
  assert.equal(rt.get(id).status, 'failed');
  assert.deepEqual(
    rt.artifacts(id).map((r) => r.callId),
    ['a', 'd'],
  );
});

test('an event write failure rolls back the corresponding receipt', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const database = setup(t);
  const rt = open(database, { permission: 'allow' });
  t.after(() => rt.close());
  const id = create(rt);
  const db = new DatabaseSync(database);
  try {
    db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON omni_events
      WHEN json_extract(NEW.body, '$.type') = 'tool.completed'
      BEGIN SELECT RAISE(FAIL, 'injected event failure'); END`);
  } finally {
    db.close();
  }
  await assert.rejects(rt.run(id, 'publish'), /injected event failure/);
  assert.deepEqual(rt.artifacts(id), []);
  assert.equal(rt.events(id).at(-1).type, 'turn.failed');
  assert.equal(
    rt.events(id).some((e) => e.type === 'tool.completed'),
    false,
  );
});

test('a fork detects a parent change while preparing the snapshot', async (t) => {
  const database = setup(t);
  const rt = open(database, { permission: 'allow' });
  const other = open(database);
  t.after(() => {
    rt.close();
    other.close();
  });
  const id = create(rt);
  await rt.run(id, 'publish');
  assert.throws(
    () =>
      rt.fork(id, {
        get title() {
          other.update(id, { title: 'updated' });
          return 'snapshot';
        },
      }),
    { code: 'CONFLICT' },
  );
  assert.deepEqual(
    rt.list().map((session) => session.id),
    [id],
  );
  assert.equal(rt.artifacts(id).length, 1);
});
