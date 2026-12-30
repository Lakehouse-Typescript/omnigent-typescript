import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'omni-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const common = ['dist/cli.js', '--database', join(dir, 'sessions.sqlite')];
  const invoke = (...args) =>
    execFileSync(process.execPath, [...common, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 15000,
    });
  const json = (...args) => JSON.parse(invoke(...args, '--json'));
  const run = (...args) => promisify(execFile)(process.execPath, [...common, ...args], { timeout: 15000 });
  return { dir, invoke, run, json };
}
const moduleFlags = ['--module', 'examples/warehouse.mjs'];
test('CLI resumes, switches, branches and replays from durable storage across processes', (t) => {
  const { invoke, json } = setup(t);
  const { session } = json(
    'run',
    'How many filters?',
    ...moduleFlags,
    '--config',
    'examples/warehouse.yaml',
  );
  const { id, pending } = session;
  assert.equal(json('show', id).pending.id, pending.id);
  assert.equal(json('approve', id, pending.id, ...moduleFlags).text, '24 units in stock.');
  const branch = json('fork', id, '--title', 'Branch', ...moduleFlags);
  assert.equal(branch.parentId, id);
  assert.equal(json('switch', id, '--harness', 'reviewer', ...moduleFlags).harness, 'reviewer');
  assert.equal(json('resume', id, 'Check count', ...moduleFlags).text, 'Last lookup: 24.');
  assert.equal(json('list').length, 2);
  assert.equal(json('history', id).length, 6);
  const replay = invoke('events', id, '--after', '2')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  assert.equal(replay[0].sequence, 3);
  assert.equal(replay.at(-1).type, 'turn.completed');
  const next = json('resume', branch.id, 'grinders', ...moduleFlags);
  assert.equal(json('deny', branch.id, next.session.pending.id, ...moduleFlags).text, 'Lookup declined.');
});
test('CLI sends a single side effect when independent processes approve together', async (t) => {
  const { dir, json, run } = setup(t);
  const file = join(dir, 'run.mjs');
  const log = join(dir, 'dispatch.log');
  writeFileSync(
    file,
    `
    import {appendFileSync} from 'node:fs';
    export const tools=[{name:'check',description:'check',parameters:{type:'object'},execute(){appendFileSync(${JSON.stringify(log)},'x');return 'OK';}}];
    export const harnesses={local({step}){return step===1?{calls:[{id:'c',name:'check',arguments:{}}]}:{text:'Done'};}};
  `,
  );
  const config = join(dir, 'config.yaml');
  writeFileSync(config, 'name: example\nexecutor: {harness: local}\nlocal: {tools: [check]}');
  const { session } = json('run', 'Count', '--config', config, '--module', file);
  const approve = () => run('approve', session.id, session.pending.id, '--module', file);
  const attempts = await Promise.allSettled([approve(), approve()]);
  assert.deepEqual(attempts.map((a) => a.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(readFileSync(log, 'utf8'), 'x');
  assert.equal(json('show', session.id).turns, 1);
});
test('the installed CLI help, demo, JSON lines and invalid options have predictable output', (t) => {
  const { invoke, run } = setup(t);
  assert.match(invoke('--help'), /remote/);
  assert.match(invoke('demo'), /24 units in stock/);
  const events = invoke('run', 'filters', '--stream', ...moduleFlags, '--config', 'examples/warehouse.yaml')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
  assert.equal(events.at(-1).type, 'approval.requested');
  assert.throws(() => invoke('run', 'hello'), /model/);
  return assert.rejects(run('run', '--unknown'), (e) => e.code === 1 && e.stderr.includes('unknown'));
});
test(
  'a second CLI process interrupts a provider waiting for its first byte',
  { timeout: 12000 },
  async (t) => {
    const { run, json } = setup(t);
    const arrived = Promise.withResolvers();
    const server = createServer(() => arrived.resolve()).listen(0, '127.0.0.1');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    await once(server, 'listening');
    const result = run(
      'run',
      'silent',
      '--model',
      'local',
      '--url',
      'http://127.0.0.1:' + server.address().port,
      '--timeout',
      '8000',
    ).catch((e) => e);
    await arrived.promise;
    const [{ id }] = json('list');
    assert.equal(json('interrupt', id).status, 'cancelled');
    const error = await result;
    assert.match(error.stderr, /interrupted by another process/);
    assert.equal(json('show', id).status, 'cancelled');
    assert.deepEqual(json('history', id), []);
  },
);
test('an in-memory deadline keeps Node alive until an unresponsive callback is cancelled', () => {
  const code = `
    import {Runtime} from 'omnigent-typescript';
    const rt=new Runtime({harnesses:{stuck:()=>new Promise(()=>{})}});
    const {id}=rt.create({harness:'stuck'});
    try{await rt.run(id,'pause',{timeoutMs:15});}
    catch(error){console.log(error.name,rt.get(id).status);}
    finally{rt.close();}
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    timeout: 5000,
    stdio: 'pipe',
    encoding: 'utf8',
  });
  assert.equal(output.trim(), 'TimeoutError cancelled');
});
