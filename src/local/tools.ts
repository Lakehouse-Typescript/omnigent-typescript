import { Ajv, type ValidateFunction } from 'ajv';
import { check, interruptible, nonempty, object, OmnigentError } from '../errors.js';
import { parseArtifact, type ArtifactReceipt } from './artifacts.js';
import type {
  Args,
  Json,
  Permission,
  RuntimeOptions,
  Tool,
  ToolCall,
  ToolContext,
  ToolDefinition,
} from './types.js';

export function defineTool<T extends object = Args>(
  tool: ToolDefinition & {
    permission?: Permission;
    execute: (input: T, context: ToolContext) => Json | Promise<Json>;
  },
): Tool {
  return { ...tool, execute: (args, context) => tool.execute(args as T, context) };
}

// JSON round trips must preserve the exact arguments presented for approval.
export function json(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === 'number') {
      check(Number.isFinite(item), 'Expected a finite number', 'PROTOCOL');
    }
    check(
      !['undefined', 'bigint', 'function', 'symbol'].includes(typeof item),
      'Expected a JSON value',
      'PROTOCOL',
    );
    return item;
  });
  return encoded;
}

export class Tools {
  private readonly entries = new Map<string, { tool: Tool; validate: ValidateFunction }>();
  constructor(
    tools: Tool[] = [],
    private readonly policy?: RuntimeOptions['policy'],
  ) {
    const ajv = new Ajv({ ownProperties: true, addUsedSchema: false });
    for (const tool of tools) {
      check(/^[A-Za-z0-9_-]{1,64}$/u.test(tool.name) && nonempty(tool.name), 'Invalid tool name');
      check(!this.entries.has(tool.name), 'Duplicate tool: ' + tool.name);
      check(
        typeof tool.execute === 'function' && typeof tool.description === 'string',
        'Invalid definition for ' + tool.name,
      );
      check(
        tool.permission === undefined || ['allow', 'ask', 'deny'].includes(tool.permission),
        'Invalid permission',
      );
      check(
        object(tool.parameters) && tool.parameters.type === 'object' && !tool.parameters.$async,
        'Expected an object schema for ' + tool.name,
      );
      const parameters = structuredClone(tool.parameters);
      this.entries.set(tool.name, { tool: { ...tool, parameters }, validate: ajv.compile(parameters) });
    }
  }

  private get(name: string) {
    const entry = this.entries.get(name);
    check(entry, 'Unregistered tool: ' + name, 'TOOL_DENIED');
    return entry;
  }

  definitions(names: string[]): ToolDefinition[] {
    check(Array.isArray(names) && names.length === new Set(names).size, 'Expected distinct tool names');
    return names.map((name) => {
      const { tool } = this.get(name);
      return { name, description: tool.description, parameters: structuredClone(tool.parameters) };
    });
  }

  validate(calls: ToolCall[], names: string[]): void {
    for (const call of calls) {
      check(
        call && nonempty(call.id) && nonempty(call.name) && object(call.arguments),
        'Invalid tool call',
        'TOOL_INPUT',
      );
      check(names.includes(call.name), 'Tool unavailable in this session: ' + call.name, 'TOOL_DENIED');
      const { tool, validate } = this.get(call.name);
      check(tool.permission !== 'deny', 'Tool denied: ' + call.name, 'TOOL_DENIED');
      if (!validate(call.arguments)) {
        const issue = validate.errors?.[0];
        throw new OmnigentError(
          'TOOL_INPUT',
          `Invalid arguments for ${call.name}: ${issue?.instancePath} ${issue?.message}`,
        );
      }
    }
  }

  async permission(call: ToolCall, ctx: ToolContext): Promise<Permission> {
    const configured = this.get(call.name).tool.permission ?? 'ask';
    if (!this.policy) {
      return configured;
    }
    const decision = await interruptible(this.policy(structuredClone(call), { ...ctx }), ctx.signal);
    check(['allow', 'ask', 'deny'].includes(decision), 'Invalid policy decision', 'TOOL_DENIED');
    if (decision === 'deny' || configured === 'deny') {
      return 'deny';
    }
    return configured === 'ask' || decision === 'ask' ? 'ask' : 'allow';
  }

  async execute(call: ToolCall, ctx: ToolContext): Promise<{ output: string; artifact?: ArtifactReceipt }> {
    ctx.signal.throwIfAborted();
    const result = await interruptible(
      this.get(call.name).tool.execute(structuredClone(call.arguments), { ...ctx }),
      ctx.signal,
    );
    if (object(result) && result.type === 'omnigent.artifact') {
      const file = parseArtifact(result);
      const { sessionId, turnId, callId } = ctx;
      return { output: json(file), artifact: { ...file, sessionId, turnId, callId, name: call.name } };
    }
    return { output: typeof result === 'string' ? result : json(result) };
  }
}
