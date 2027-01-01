// Run `npm run demo` from the repository root.

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Runtime, parseLauncher } from 'omnigent-typescript';
import { harnesses, tools } from './warehouse.mjs';

const dir = await mkdtemp(join(tmpdir(), 'warehouse-'));
const options = { database: join(dir, 'inventory.sqlite'), harnesses, tools };
let runtime = new Runtime(options);
try {
  const config = parseLauncher(await readFile(new URL('./warehouse.yaml', import.meta.url), 'utf8'));
  const { id } = runtime.create(config);
  const lookup = await runtime.run(id, 'How many filters are available?');
  const approval = lookup.session.pending;
  assert.equal(approval.call.arguments.sku, 'filters');
  console.log('Review', approval.call.name, approval.call.arguments);
  runtime.close();
  runtime = new Runtime(options);
  const answer = await runtime.resolve(id, approval.id, 'allow');
  assert.equal(answer.text, '24 units in stock.');
  console.log(answer.text);
  const branch = runtime.fork(id, { harness: 'reviewer', tools: [] });
  const review = await runtime.run(branch.id, 'Check the count');
  assert.equal(review.text, 'Last lookup: 24.');
  console.log(review.text);
  console.log(
    runtime
      .events(id)
      .map((e) => e.type)
      .join(' → '),
  );
} finally {
  runtime.close();
  await rm(dir, { recursive: true, force: true });
}
