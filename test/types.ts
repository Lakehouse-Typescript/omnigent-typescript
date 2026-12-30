import {
  Runtime,
  defineTool,
  type ToolCall,
  type Harness,
  type SessionOptions,
  type LocalEvent,
} from 'omnigent-typescript/local';
import { OmnigentClient, type ServerEvent, type SessionInput } from 'omnigent-typescript/client';
import { HttpError } from 'omnigent-typescript/errors';
import { type Message, chatCompletions, artifact, type ArtifactReceipt } from 'omnigent-typescript';

const lookup = defineTool<{ sku: string }>({
  name: 'lookup',
  description: 'Check stock',
  parameters: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
  execute: async ({ sku }, ctx) => ({ sku, turnId: ctx.turnId, callId: ctx.callId }),
});
const model: Harness = async function* ({ step, messages }) {
  const message: Message | undefined = messages.at(-1);
  if (step === 1) {
    const call: ToolCall = { id: '1', name: 'lookup', arguments: { sku: 'filters' } };
    yield { calls: [call] };
  } else {
    yield { text: message?.text ?? 'ok' };
  }
};
const options: SessionOptions = { tools: ['lookup'], harness: 'model', limits: { maxCalls: 1 } };
const rt = new Runtime({ harnesses: { model, chat: chatCompletions() }, tools: [lookup] });
const events: LocalEvent[] = [];
const result = await rt.run(rt.create(options).id, 'Inventory', {
  onEvent: (event) => {
    events.push(event);
  },
});
const { session } = result;
if (session.pending) {
  await rt.resolve(session.id, session.pending.id, 'deny');
}
const publish = defineTool({
  name: 'publish',
  description: 'Save the table',
  parameters: { type: 'object' },
  execute: async () =>
    artifact({
      uri: 'seaweedfs:///data/part.parquet',
      size: 512,
      eTag: '"v2"',
      rows: 10,
      format: 'parquet',
    }),
});
const receipts: ArtifactReceipt[] = rt.artifacts(session.id);
const references: readonly { uri: string; size: number; eTag: string }[] = receipts;
console.log(references, publish.name);
rt.close();
const c = new OmnigentClient();
const input: SessionInput = { type: 'interrupt', data: {} };
await c.sessions.post('s', input);
for await (const event of c.sessions.send('s', 'Count', {
  onElicitation: () => ({ action: 'decline' }),
  onTool: ({ callId }) => callId,
})) {
  const e: ServerEvent = event;
  if (e.type === 'response.output_text.delta') {
    console.log(e.delta);
  }
}
try {
  await c.health();
} catch (error) {
  if (error instanceof HttpError) {
    console.error(error.status);
  }
}
export async function invalidInputs() {
  // @ts-expect-error Every receipt pins a file version.
  artifact({ uri: 'seaweedfs:///data/report.parquet', size: 1 });
  // @ts-expect-error Count values must survive JSON transport.
  artifact({ uri: 'seaweedfs:///a', size: 1, eTag: '"v1"', rows: 5n });
  // @ts-expect-error Approval requires a decision from the closed union.
  await rt.resolve('s', 'a', 'maybe');
  // @ts-expect-error A launcher needs a harness.
  rt.create({ model: 'any' });
  // @ts-expect-error Input text has a fixed type.
  await c.sessions.postMessage('s', 42);
}
