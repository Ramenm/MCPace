import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { repoRoot } from '../../scripts/lib/project-metadata.mjs';

test('architecture boundary guard enforces phase-two module and legacy boundaries', () => {
  const result = spawnSync(process.execPath, ['scripts/architecture-boundary-guard.mjs', '--json', '--enforce'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'mcpace.architectureBoundaryGuard.v1');
  assert.equal(report.status, 'pass');
  const ids = new Map(report.checks.map((check) => [check.id, check]));
  assert.equal(ids.get('inline-test-modules')?.actual, 0);
  assert.equal(ids.get('service-legacy-cleanup-quarantined')?.ok, true);
  assert.equal(ids.get('network-boundary-no-regression')?.ok, true);
  assert.equal(ids.get('outbound-network-runtime-debt')?.actual, 0);
  assert.equal(ids.get('application-architecture-no-regression')?.ok, true);
  assert.equal(ids.get('application-cli-bridges')?.actual, 2);
  assert.equal(ids.get('application-dependency-cycles')?.actual, 4);
  assert.equal(ids.get('approval-authority-no-regression')?.ok, true);
  assert.equal(ids.get('approval-authority-runtime-debt')?.actual, report.budgets.approvalAuthorityRuntimeDebt);
  assert.equal(ids.get('state-durability-no-regression')?.ok, true);
  assert.equal(
    ids.get('state-durability-runtime-debt')?.actual,
    report.budgets.stateDurabilityRuntimeDebt,
  );
  assert.equal(
    report.budgetSources.stateDurabilityRuntimeDebt,
    'reports/state-durability-baseline.json',
  );
  assert.ok(ids.get('service-rs-production-lines')?.actual <= ids.get('service-rs-production-lines')?.max);
});
