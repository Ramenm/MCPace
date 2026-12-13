import { spawnSync } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { discoverTestFiles } from './test-discovery.mjs';

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_CONCURRENCY = 1;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_CONCURRENCY = 256;

function positiveInteger(name, raw, max) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new Error(`${name} must be a positive integer no greater than ${max}`);
  }
  return value;
}

function requireValue(argv, index, option) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${option} requires a value`);
  }
  return value;
}

export function parseStandardNodeTestOptions(argv = []) {
  if (!Array.isArray(argv)) throw new TypeError('standard test runner arguments must be an array');
  const options = {
    list: false,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    concurrency: DEFAULT_CONCURRENCY,
    repoRoot: null,
    testRoots: [],
  };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--list') {
      if (seen.has(token)) throw new Error(`duplicate option: ${token}`);
      seen.add(token);
      options.list = true;
      continue;
    }
    if (token === '--timeout-ms' || token === '--concurrency' || token === '--repo') {
      if (seen.has(token)) throw new Error(`duplicate option: ${token}`);
      seen.add(token);
      const raw = requireValue(argv, index, token);
      index += 1;
      if (token === '--timeout-ms') {
        options.timeoutMs = positiveInteger(token, raw, MAX_TIMEOUT_MS);
      } else if (token === '--concurrency') {
        options.concurrency = positiveInteger(token, raw, MAX_CONCURRENCY);
      } else {
        options.repoRoot = path.resolve(raw);
      }
      continue;
    }
    if (token === '--test-root') {
      const raw = requireValue(argv, index, token);
      index += 1;
      if (options.testRoots.includes(raw)) {
        throw new Error(`duplicate test root: ${raw}`);
      }
      options.testRoots.push(raw);
      continue;
    }
    throw new Error(`unknown option: ${token}`);
  }
  return Object.freeze({
    ...options,
    testRoots: Object.freeze([...options.testRoots]),
  });
}

export function createStandardNodeTestPlan(repoRoot, testRoots, options) {
  const root = path.resolve(repoRoot);
  if (!Array.isArray(testRoots) || testRoots.length === 0) {
    throw new Error('standard Node test runner requires at least one test root');
  }
  if (!options || typeof options !== 'object') {
    throw new TypeError('standard Node test runner options are required');
  }
  const files = discoverTestFiles(root, testRoots);
  if (files.length === 0) {
    throw new Error('standard Node test runner discovered zero tests');
  }
  const args = Object.freeze([
    '--test',
    `--test-concurrency=${options.concurrency}`,
    `--test-timeout=${options.timeoutMs}`,
    ...files,
  ]);
  return Object.freeze({
    schema: 'mcpace.standardNodeTestPlan.v1',
    executor: 'node:test',
    repoRoot: root,
    testRoots: Object.freeze([...testRoots]),
    timeoutMs: options.timeoutMs,
    concurrency: options.concurrency,
    files,
    command: process.execPath,
    args,
  });
}

export function standardNodeSuiteTimeoutMs(plan) {
  // Node --test executes each file as a separate worker. The per-file test
  // timeout must not also cap the entire serial 125-file suite.
  const batches = Math.ceil(plan.files.length / plan.concurrency);
  const expectedMaximum = plan.timeoutMs * batches + 60_000;
  return Math.max(60_000, Math.min(2 * 60 * 60 * 1000, expectedMaximum));
}

export function executeStandardNodeTestPlan(plan, options = {}) {
  if (!plan || plan.schema !== 'mcpace.standardNodeTestPlan.v1') {
    throw new Error('invalid standard Node test plan');
  }
  const stdio = options.stdio ?? 'inherit';
  if (stdio !== 'inherit' && stdio !== 'pipe') {
    throw new Error('standard Node test stdio must be inherit or pipe');
  }
  const env = { ...(options.env ?? process.env) };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(plan.command, plan.args, {
    cwd: plan.repoRoot,
    env,
    stdio,
    encoding: stdio === 'pipe' ? 'utf8' : undefined,
    timeout: options.processTimeoutMs ?? standardNodeSuiteTimeoutMs(plan),
    windowsHide: true,
    shell: false,
  });
  return Object.freeze({
    status: result.status,
    signal: result.signal,
    error: result.error ? String(result.error.message ?? result.error) : null,
    stdout: stdio === 'pipe' ? String(result.stdout ?? '') : '',
    stderr: stdio === 'pipe' ? String(result.stderr ?? '') : '',
  });
}
