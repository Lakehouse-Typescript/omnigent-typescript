import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const temp = await mkdtemp(join(tmpdir(), 'omni-consumer-'));
function run(bin, args, cwd = temp) {
  try {
    return execFileSync(bin, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 120000,
    });
  } catch (error) {
    if (error.stdout) {
      console.error(error.stdout);
    }
    throw error;
  }
}
try {
  const [pkg] = JSON.parse(
    run('npm', ['pack', '--silent', '--json', '--pack-destination', temp], process.cwd()),
  );
  assert.ok(
    pkg.files.every((f) =>
      /^(dist\/.+\.(?:d\.ts|js)|examples\/.+\.(?:mjs|yaml)|README\.md|FEATURES\.md|GUIDE\.md|LICENSE|NOTICE|package\.json)$/u.test(
        f.path,
      ),
    ),
  );
  await writeFile(join(temp, 'package.json'), JSON.stringify({ type: 'module', private: true }));
  run('npm', [
    'install',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--prefer-offline',
    join(temp, pkg.filename),
    '@types/node@>=22',
  ]);
  const installed = join(temp, 'node_modules', pkg.name);
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
  const imports = Object.keys(manifest.exports)
    .filter((k) => k !== './package.json')
    .map((k) => pkg.name + k.slice(1));
  await writeFile(
    join(temp, 'imports.mjs'),
    imports.map((name) => 'await import(' + JSON.stringify(name) + ');').join('\n'),
  );
  run(process.execPath, ['imports.mjs']);
  const cli = join(temp, 'node_modules', '.bin', 'omnigent-typescript');
  assert.match(run(cli, ['--help']), /sessions/);
  assert.match(run(cli, ['demo']), /24 units in stock/);
  const local = JSON.parse(
    run(cli, [
      'run',
      'filters',
      '--json',
      '--database',
      './example.sqlite',
      '--config',
      join(installed, 'examples/warehouse.yaml'),
      '--module',
      join(installed, 'examples/warehouse.mjs'),
    ]),
  );
  assert.equal(local.session.pending.call.arguments.sku, 'filters');
  await copyFile('test/types.ts', join(temp, 'consumer.ts'));
  let count = 0;
  for (const file of ['README.md', 'GUIDE.md', 'FEATURES.md']) {
    const contents = await readFile(join(installed, file), 'utf8');
    for (const snippet of contents.matchAll(/^```ts\n([\s\S]*?)^```/gm)) {
      await writeFile(join(temp, 'snippet-' + ++count + '.ts'), snippet[1]);
    }
  }
  assert.ok(count >= 5);
  await writeFile(
    join(temp, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        module: 'NodeNext',
        target: 'ES2023',
        types: ['node'],
        strict: true,
        noEmit: true,
        skipLibCheck: false,
      },
    }),
  );
  run(resolve('node_modules/.bin/tsc'), ['-p', 'tsconfig.json']);
  run(resolve('node_modules/.bin/tsc'), ['-p', 'tsconfig.json', '--lib', 'ES2023']);
  console.log(
    'Installed',
    pkg.filename,
    pkg.size,
    'bytes. Checked',
    imports.length,
    'entry points, CLI, demo, consumer types and',
    count,
    'TypeScript examples.',
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
