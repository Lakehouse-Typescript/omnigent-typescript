import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { Runtime, ollama, chatCompletions } from 'omnigent-typescript/local';

const root = process.env.OLLAMA_TS_ROOT ?? '../ollama-typescript';
const api = await import(pathToFileURL(resolve(root, 'dist/index.js')).href);
const store = new api.ModelStore(process.env.OLLAMA_TS_MODELS ?? resolve(root, '.local/models'));
const model = 'qwen2.5:0.5b';

async function checkModel(harness, provider) {
  const runtime = new Runtime({ harnesses: { [harness]: provider } });
  try {
    const { id } = runtime.create({ harness, model, limits: { maxTokens: 400 } });
    const deltas = [];
    const result = await runtime.run(id, 'What is the capital of France?', {
      timeoutMs: 120000,
      onEvent: (e) => {
        if (e.type === 'response.output_text.delta') {
          deltas.push(e.delta);
        }
      },
    });
    assert.match(result.text, /Paris/i);
    assert.equal(deltas.join(''), result.text);
    assert.ok(deltas.length > 1);
    assert.ok(result.session.usage.outputTokens > 0);
    console.log(harness, result.text, result.session.usage);
  } finally {
    runtime.close();
  }
}
async function checkLookup(url) {
  const dir = await mkdtemp(join(tmpdir(), 'omni-lookup-'));
  let runs = 0;
  const options = {
    database: join(dir, 'stock.sqlite'),
    harnesses: {
      local: ollama({
        baseUrl: url,
        temperature: 0,
        maxOutputTokens: 48,
        parallelToolCalls: false,
        toolChoice: 'required',
      }),
    },
    tools: [
      {
        name: 'inventory',
        description: 'Read the inventory count for an item.',
        parameters: {
          type: 'object',
          properties: { sku: { type: 'string', enum: ['filters', 'grinders'] } },
          required: ['sku'],
          additionalProperties: false,
        },
        execute: ({ sku }) => {
          runs++;
          return { filters: 24, grinders: 3 }[sku];
        },
      },
    ],
  };
  let rt = new Runtime(options);
  try {
    const { id } = rt.create({
      harness: 'local',
      model,
      tools: ['inventory'],
      limits: { maxCalls: 1, maxSteps: 2 },
    });
    const { session } = await rt.run(id, 'Use inventory to count filters.', { timeoutMs: 300000 });
    assert.equal(runs, 0);
    const { pending } = session;
    assert.equal(pending?.call.arguments.sku, 'filters');
    console.log('Model requested', pending.call.name, pending.call.arguments);
    rt.close();
    rt = new Runtime(options);
    const final = await rt.resolve(id, pending.id, 'allow', { timeoutMs: 300000 });
    assert.equal(runs, 1);
    assert.equal(rt.history(id)[2].text, '24');
    assert.equal(final.session.status, 'idle');
    assert.match(final.text, /\b24\b/);
    console.log('After restart:', final.text, final.session.usage);
  } finally {
    rt.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const settings = { temperature: 0, maxOutputTokens: 48 };
const server = await api.startServer({ port: 0, threads: 5, store });
try {
  await checkLookup(server.url);
  await checkModel('ollama', ollama({ ...settings, baseUrl: server.url }));
  await checkModel('chat', chatCompletions({ ...settings, baseUrl: server.url + '/v1' }));
} finally {
  await server.close();
}
const vllm = await import(
  pathToFileURL(resolve(process.env.VLLM_TS_ROOT ?? '../vllm-typescript', 'dist/index.js')).href
);
const llm = await vllm.LLM.load({
  model: store.blob((await store.get(model)).blob),
  servedModelName: model,
  blockSize: 4,
  maxNumBatchedTokens: 8,
});
try {
  const endpoint = await vllm.startServer(llm, { port: 0 });
  try {
    await checkModel('vllm', chatCompletions({ ...settings, baseUrl: endpoint.url + '/v1' }));
  } finally {
    await endpoint.close();
  }
} finally {
  await llm.close();
}
