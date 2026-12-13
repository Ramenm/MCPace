import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const repoRoot = path.resolve(import.meta.dirname, '../..');

function nodeScript(script, args = [], options = {}) {
  return spawnSync(process.execPath, [path.join(repoRoot, script), ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    ...options,
  });
}

test('dependency policy passes for the repository lockfile and npm defaults', () => {
  const result = nodeScript('scripts/verify-dependency-policy.mjs', ['--json']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'pass');
  assert.equal(report.failures, 0);
  const cargoLockFinding = report.findings.find((item) => item.id === 'cargo-lock-standard-crates-synced');
  assert.ok(cargoLockFinding, 'Cargo.lock refresh status should be reported after upstream crate migration');
  assert.ok(['pass', 'warn'].includes(cargoLockFinding.status));
});

test('package lock omits hoisted native optional packages from source installs', () => {
  const cliPackage = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages/npm/cli/package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
  for (const name of Object.keys(cliPackage.optionalDependencies ?? {})) {
    assert.equal(lock.packages?.[`node_modules/${name}`], undefined, `${name} should not be locked as a hoisted registry package in source installs`);
    assert.deepEqual(
      lock.packages?.[`packages/npm/cli/node_modules/${name}`],
      { version: cliPackage.version, optional: true },
      `${name} should be represented as an omitted optional workspace stub with an explicit version`,
    );
  }
});

test('workflow policy passes and retains MCPace-specific release checks', () => {
  const result = nodeScript('scripts/verify-workflow-policy.mjs', ['--json']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.ok(['pass', 'warn'].includes(report.status));
  assert.equal(report.failures, 0);
  assert.ok(report.findings.some((item) => item.id === 'release-attestation-step' && item.status === 'pass'));
});

test('workflow policy delegates generic workflow analysis to actionlint and zizmor', () => {
  const result = nodeScript('scripts/verify-workflow-policy.mjs', ['--json']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.ok(report.findings.some((item) => item.id === 'workflow-generic-analysis-delegated' && item.status === 'pass'));
  assert.equal(report.findings.some((item) => item.id === 'workflow-inline-expression'), false);
  assert.equal(report.findings.some((item) => item.id === 'action-pin'), false);
  assert.ok(report.findings.some((item) => item.id === 'workflow-explicit-permissions'));
  assert.ok(report.findings.some((item) => item.id === 'publish-native-contract-enforced'));
});

test('dependency policy rejects lockfiles without integrity on external packages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpace-dep-policy-'));
  try {
    fs.mkdirSync(path.join(dir, 'packages/npm/cli'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.npmrc'), 'ignore-scripts=true\n');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', version: '1.0.0' }));
    fs.writeFileSync(path.join(dir, 'packages/npm/cli/package.json'), JSON.stringify({ name: '@mcpace/cli', version: '1.0.0', optionalDependencies: {} }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/bad': { name: 'bad', version: '1.0.0', resolved: 'https://registry.npmjs.org/bad/-/bad-1.0.0.tgz' }, 'packages/npm/cli': { name: '@mcpace/cli', version: '1.0.0' } } }));
    const result = nodeScript('scripts/verify-dependency-policy.mjs', ['--json', '--repo', dir]);
    assert.notEqual(result.status, 0, result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'fail');
    assert.ok(report.findings.some((item) => item.id === 'external-packages-have-integrity' && item.status === 'fail'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('dependency policy can enforce Cargo.lock refresh on release hosts with Rust installed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpace-cargo-lock-policy-'));
  try {
    fs.mkdirSync(path.join(dir, 'packages/npm/cli'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.npmrc'), 'ignore-scripts=true\n');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', version: '1.0.0' }));
    fs.writeFileSync(path.join(dir, 'packages/npm/cli/package.json'), JSON.stringify({ name: '@mcpace/cli', version: '1.0.0', optionalDependencies: {} }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'packages/npm/cli': { name: '@mcpace/cli', version: '1.0.0', optionalDependencies: {} } } }));
    fs.writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "mcpace"\nversion = "1.0.0"\n\n[dependencies]\nserde_json = "1"\nclap = { version = "4", features = ["derive"] }\n');
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), '[[package]]\nname = "serde_json"\nversion = "0.9.0"\n');

    const result = nodeScript('scripts/verify-dependency-policy.mjs', ['--json', '--enforce-cargo-lock', '--repo', dir]);
    assert.notEqual(result.status, 0, result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, 'fail');
    assert.ok(report.findings.some((item) => item.id === 'cargo-lock-standard-crates-synced' && item.status === 'fail'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
