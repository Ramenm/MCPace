import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { repoRoot } from '../../scripts/lib/project-metadata.mjs';

test('architecture debt inventory reports large modules, public surface, and legacy hotspots', () => {
  const result = spawnSync(process.execPath, ['scripts/architecture-debt-inventory.mjs', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'mcpace.architectureDebtInventory.v1');
  assert.ok(report.summary.rustFiles > 0);
  assert.ok(report.summary.largeRustProductionFiles > 0);
  assert.ok(report.rust.topProductionRustFiles.some((item) => item.file === 'src/server/loader.rs'));
  assert.equal(report.libSurface.publicModuleCount, 0);
  assert.ok(report.legacy.hotspotLiterals.some((item) => item.literal === 'sse-legacy'));
  assert.ok(report.recommendedSplits.length > 0);
  assert.equal(report.networkBoundary.status, 'pass');
  assert.equal(report.networkBoundary.closureStatus, 'closed');
  assert.equal(report.summary.outboundNetworkRuntimeDebt, 0);
  assert.equal(report.networkBoundary.countsByKind['raw-authority-dispatch'], 3);
  assert.equal(report.applicationArchitecture.status, 'pass');
  assert.equal(report.applicationArchitecture.closureStatus, 'open');
  assert.equal(report.summary.applicationCliBridges, 2);
  assert.equal(report.summary.applicationDependencyCycles, 4);
  assert.equal(report.summary.applicationArchitectureRuntimeDebt, 6);
  assert.equal(report.approvalAuthority.status, 'pass');
  assert.equal(report.approvalAuthority.closureStatus, 'open');
  assert.equal(report.summary.approvalAuthorityOccurrences, 76);
  assert.equal(report.summary.approvalAuthorityRuntimeDebt, 72);
  const stateBaseline = JSON.parse(
    fs.readFileSync(`${repoRoot}/reports/state-durability-baseline.json`, 'utf8'),
  );
  const stateRuntimeDebt = stateBaseline.entries
    .filter((entry) => entry.disposition === 'runtime-debt').length;
  assert.equal(report.stateDurability.status, 'pass');
  assert.equal(report.stateDurability.closureStatus, stateRuntimeDebt === 0 ? 'closed' : 'open');
  assert.equal(report.stateDurability.findings, stateBaseline.entries.length);
  assert.equal(report.stateDurability.remainingRuntimeDebt, stateRuntimeDebt);
  assert.equal(report.stateDurability.baselineRuntimeDebt, stateRuntimeDebt);
  assert.equal(report.summary.stateDurabilityFindings, stateBaseline.entries.length);
  assert.equal(report.summary.stateDurabilityRuntimeDebt, stateRuntimeDebt);
});

test('legacy boundary guard keeps legacy and compatibility markers quarantined', () => {
  const result = spawnSync(process.execPath, ['scripts/legacy-boundary-guard.mjs', '--json', '--enforce'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema, 'mcpace.legacyBoundaryGuard.v1');
  assert.equal(report.status, 'pass');
  assert.ok(report.allowedFiles > 0);
});
