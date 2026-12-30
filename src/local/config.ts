import { parseDocument } from 'yaml';
import { check, nonempty, object } from '../errors.js';
import { validateLimits } from './model.js';
import type { SessionOptions, Limits } from './types.js';

function keys(value: Record<string, unknown>, allowed: string[]) {
  for (const k of Object.keys(value)) {
    check(allowed.includes(k), 'Unsupported launcher setting: ' + k);
  }
}

/** Read an inert single-file launcher. Capabilities come from the host registry. */
export function parseLauncher(source: string): SessionOptions {
  check(
    typeof source === 'string' && Buffer.byteLength(source) <= 1024 * 1024,
    'Expected up to 1 MiB of YAML',
  );
  const doc = parseDocument(source, { uniqueKeys: true });
  check(
    !doc.errors.length && !doc.warnings.length,
    doc.errors[0]?.message ?? doc.warnings[0]?.message ?? 'Invalid YAML',
  );
  const raw: unknown = doc.toJS({ maxAliasCount: 0 });
  check(object(raw), 'Expected a launcher mapping');
  keys(raw, ['spec_version', 'name', 'description', 'executor', 'prompt', 'local']);
  check(raw.spec_version === undefined || raw.spec_version === 1, 'Expected spec_version 1');
  check(nonempty(raw.name) && object(raw.executor), 'Expected a name and executor');
  const ex = raw.executor;
  keys(ex, ['type', 'harness', 'model', 'config']);
  check(ex.type === undefined || ex.type === 'omnigent', 'Unsupported executor type');
  const config = ex.config ?? {};
  check(object(config), 'Expected executor.config');
  keys(config, ['harness', 'model']);
  check(
    !(Object.hasOwn(ex, 'harness') && Object.hasOwn(config, 'harness')) &&
      !(Object.hasOwn(ex, 'model') && Object.hasOwn(config, 'model')),
    'Specify harness and model only once',
  );
  const harness = ex.harness ?? config.harness;
  const model = ex.model ?? config.model ?? '';
  check(nonempty(harness) && typeof model === 'string', 'Expected a harness and optional model name');
  const prompt = raw.prompt ?? '';
  check(typeof prompt === 'string', 'Expected a prompt string');
  const local = raw.local ?? {};
  check(object(local), 'Expected local options');
  keys(local, ['tools', 'limits']);
  const tools = local.tools ?? [];
  check(
    Array.isArray(tools) && tools.every(nonempty) && new Set(tools).size === tools.length,
    'Expected distinct tool names',
  );
  const limits = local.limits ?? {};
  check(object(limits), 'Expected local.limits');
  validateLimits(limits as Limits);
  return { title: raw.name, harness, model, prompt, tools, limits: limits as Limits };
}
