import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

import {
  createStandardNodeTestPlan,
  executeStandardNodeTestPlan,
  parseStandardNodeTestOptions,
  standardNodeSuiteTimeoutMs,
} from '../../scripts/lib/standard-node-test-runner.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');

function fixtureRepo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpace-standard-node-'));
  const testRoot = path.join(root, 'tests');
  fs.mkdirSync(testRoot, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(testRoot, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return root;
}

test('standard runner options are bounded and reject ambiguous input', () => {
  assert.deepEqual(parseStandardNodeTestOptions([]), {
    list: false,
    timeoutMs: 600_000,
    concurrency: 1,
    repoRoot: null,
    testRoots: [],
  });
  assert.throws(() => parseStandardNodeTestOptions(['--timeout-ms', '0']), /positive integer/i);
  assert.throws(() => parseStandardNodeTestOptions(['--concurrency', '0']), /positive integer/i);
  assert.throws(() => parseStandardNodeTestOptions(['--timeout-ms']), /requires a value/i);
  assert.throws(() => parseStandardNodeTestOptions(['--unknown']), /unknown option/i);
  assert.throws(() => parseStandardNodeTestOptions(['--list', '--list']), /duplicate option/i);
});

test('whole-suite timeout accounts for serial files and remains bounded', () => {
  assert.equal(standardNodeSuiteTimeoutMs({ files: ['one'], concurrency: 1, timeoutMs: 600_000 }), 660_000);
  assert.equal(standardNodeSuiteTimeoutMs({ files: ['one', 'two', 'three'], concurrency: 1, timeoutMs: 600_000 }), 1_860_000);
  assert.equal(standardNodeSuiteTimeoutMs({ files: ['one', 'two', 'three'], concurrency: 2, timeoutMs: 600_000 }), 1_260_000);
  assert.equal(standardNodeSuiteTimeoutMs({ files: new Array(125).fill('fixture'), concurrency: 1, timeoutMs: 600_000 }), 7_200_000);
});

test('standard runner discovers exact files and delegates execution to node test flags', () => {
  const root = fixtureRepo({
    'b.test.mjs': "import { test } from 'node:test'; test('b', () => {});\n",
    'nested/a.test.mjs': "import { test } from 'node:test'; test('a', () => {});\n",
    'ignored.mjs': 'throw new Error(\"not a test\");\n',
  });
  try {
    const plan = createStandardNodeTestPlan(root, ['tests'], {
      ...parseStandardNodeTestOptions([]),
      timeoutMs: 1234,
      concurrency: 2,
    });
    assert.equal(plan.schema, 'mcpace.standardNodeTestPlan.v1');
    assert.deepEqual(plan.files, ['tests/b.test.mjs', 'tests/nested/a.test.mjs']);
    assert.equal(plan.command, process.execPath);
    assert.deepEqual(plan.args.slice(0, 3), [
      '--test',
      '--test-concurrency=2',
      '--test-timeout=1234',
    ]);
    assert.deepEqual(plan.args.slice(3), plan.files);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('standard runner propagates success, assertion failure and test timeout', () => {
  const successRoot = fixtureRepo({
    'ok.test.mjs': "import { test } from 'node:test'; test('ok', () => {});\n",
  });
  const failureRoot = fixtureRepo({
    'bad.test.mjs': "import assert from 'node:assert/strict'; import { test } from 'node:test'; test('bad', () => assert.equal(1, 2));\n",
  });
  const timeoutRoot = fixtureRepo({
    'slow.test.mjs': "import { test } from 'node:test'; test('slow', async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); });\n",
  });
  try {
    const base = parseStandardNodeTestOptions([]);
    const success = executeStandardNodeTestPlan(
      createStandardNodeTestPlan(successRoot, ['tests'], base),
      { stdio: 'pipe' },
    );
    assert.equal(success.status, 0, success.stderr || success.stdout);

    const failure = executeStandardNodeTestPlan(
      createStandardNodeTestPlan(failureRoot, ['tests'], base),
      { stdio: 'pipe' },
    );
    assert.equal(failure.status, 1);
    assert.match(failure.stdout, /not equal|ERR_ASSERTION/i);

    const timeout = executeStandardNodeTestPlan(
      createStandardNodeTestPlan(timeoutRoot, ['tests'], { ...base, timeoutMs: 20 }),
      { stdio: 'pipe' },
    );
    assert.equal(timeout.status, 1);
    assert.match(`${timeout.stdout}\n${timeout.stderr}`, /timed out|cancelled/i);
  } finally {
    fs.rmSync(successRoot, { recursive: true, force: true });
    fs.rmSync(failureRoot, { recursive: true, force: true });
    fs.rmSync(timeoutRoot, { recursive: true, force: true });
  }
});

test('standard runner refuses an empty discovered suite', () => {
  const root = fixtureRepo({ 'readme.txt': 'none\n' });
  try {
    assert.throws(
      () => createStandardNodeTestPlan(root, ['tests'], parseStandardNodeTestOptions([])),
      /discovered zero tests/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('standard runner list mode reports the repository plan without executing tests', () => {
  const result = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts', 'run-node-tests-standard.mjs'),
    '--list',
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'mcpace.standardNodeTestPlan.v1');
  assert.ok(report.files.includes('tests/node/standard-node-test-runner.test.mjs'));
  assert.equal(report.executor, 'node:test');
});

test('standard runner is the default while guardian execution stays in a dedicated stress lane', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(packageJson.scripts['test:npm'], 'node scripts/run-node-tests-standard.mjs');
  assert.equal(packageJson.scripts['test:npm:stress'], 'node scripts/run-node-tests.mjs --quiet');
  assert.equal(packageJson.scripts['test:npm:reverse'], 'node scripts/run-node-tests.mjs --quiet --reverse');
  assert.equal(packageJson.scripts['test:npm:shuffle'], 'node scripts/run-node-tests.mjs --quiet --shuffle');

  const ciList = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts', 'check-ci.mjs'),
    '--list',
    '--json',
    '--skip-native-proofs',
  ], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(ciList.status, 0, ciList.stderr || ciList.stdout);
  const ciReport = JSON.parse(ciList.stdout);
  const nodeStep = ciReport.steps.find((step) => step.label === 'test:npm');
  assert.ok(nodeStep);
  assert.equal(nodeStep.command.includes('scripts/run-node-tests-standard.mjs'), true);
  assert.equal(nodeStep.command.includes('scripts/run-node-tests.mjs'), false);

  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.equal(workflow.includes('node-stress:'), true);
  assert.equal(workflow.includes('npm run test:npm:reverse'), true);
  assert.equal(workflow.includes('npm run test:npm:shuffle -- --seed 20260729'), true);
});
