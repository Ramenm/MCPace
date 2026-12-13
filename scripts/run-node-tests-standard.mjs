#!/usr/bin/env node
import process from 'node:process';
import { NODE_TEST_ROOTS } from './lib/test-discovery.mjs';
import { repoRoot as defaultRepoRoot } from './lib/project-metadata.mjs';
import {
  createStandardNodeTestPlan,
  executeStandardNodeTestPlan,
  parseStandardNodeTestOptions,
} from './lib/standard-node-test-runner.mjs';

function main() {
  const options = parseStandardNodeTestOptions(process.argv.slice(2));
  const root = options.repoRoot ?? defaultRepoRoot;
  const testRoots = options.testRoots.length > 0 ? options.testRoots : NODE_TEST_ROOTS;
  const plan = createStandardNodeTestPlan(root, testRoots, options);
  if (options.list) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return;
  }
  const result = executeStandardNodeTestPlan(plan, { stdio: 'inherit' });
  if (result.error) {
    process.stderr.write(`${result.error}\n`);
    process.exitCode = 1;
    return;
  }
  if (result.signal) {
    process.stderr.write(`node test runner terminated by ${result.signal}\n`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = Number.isInteger(result.status) ? result.status : 1;
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
}
