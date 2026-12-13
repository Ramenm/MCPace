import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

import {
  EXPECTED_STANDARD_TOOLS,
  parseAquaToolVersions,
  readAquaToolVersions,
  standardToolCommand,
  standardToolVersionCommand,
  standardToolVersionMatches,
} from '../../scripts/lib/standard-tools.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');

function aquaText(packages) {
  return `registries:\n- type: standard\n  ref: v4.155.1\npackages:\n${packages.map((entry) => `- name: ${entry}`).join('\n')}\n`;
}

test('aqua pins the three standard security tools to exact reviewed versions', () => {
  assert.deepEqual(EXPECTED_STANDARD_TOOLS, Object.freeze({
    actionlint: Object.freeze({ package: 'rhysd/actionlint', version: 'v1.7.12' }),
    zizmor: Object.freeze({ package: 'zizmorcore/zizmor', version: 'v1.28.0' }),
    gitleaks: Object.freeze({ package: 'gitleaks/gitleaks', version: 'v8.30.1' }),
  }));
  assert.deepEqual(readAquaToolVersions(repoRoot), {
    'rhysd/actionlint': 'v1.7.12',
    'zizmorcore/zizmor': 'v1.28.0',
    'gitleaks/gitleaks': 'v8.30.1',
  });
});

test('aqua parser rejects floating, duplicate, missing and unexpected tool declarations', () => {
  assert.throws(
    () => parseAquaToolVersions(aquaText([
      'rhysd/actionlint@latest',
      'zizmorcore/zizmor@v1.28.0',
      'gitleaks/gitleaks@v8.30.1',
    ])),
    /must use an exact version/i,
  );
  assert.throws(
    () => parseAquaToolVersions(aquaText([
      'rhysd/actionlint@v1.7.12',
      'rhysd/actionlint@v1.7.12',
      'zizmorcore/zizmor@v1.28.0',
      'gitleaks/gitleaks@v8.30.1',
    ])),
    /duplicate aqua package/i,
  );
  assert.throws(
    () => parseAquaToolVersions(aquaText([
      'rhysd/actionlint@v1.7.12',
      'zizmorcore/zizmor@v1.28.0',
    ])),
    /missing required aqua package.*gitleaks/i,
  );
  assert.throws(
    () => parseAquaToolVersions(aquaText([
      'rhysd/actionlint@v1.7.12',
      'zizmorcore/zizmor@v1.28.0',
      'gitleaks/gitleaks@v8.30.1',
      'unknown/tool@v1.0.0',
    ])),
    /unexpected aqua package/i,
  );
});

test('standard tool command plans use repository-owned configs and fail-closed modes', () => {
  const actionlint = standardToolCommand('actionlint', repoRoot);
  assert.equal(actionlint.command, 'actionlint');
  assert.deepEqual(actionlint.args.slice(0, 2), ['-config-file', path.join(repoRoot, '.github', 'actionlint.yaml')]);
  assert.ok(actionlint.args.some((entry) =>
    entry.replaceAll('\\', '/').endsWith('.github/workflows/ci.yml')));

  const zizmor = standardToolCommand('zizmor', repoRoot);
  assert.equal(zizmor.command, 'zizmor');
  assert.ok(zizmor.args.includes('--offline'));
  assert.ok(!zizmor.args.includes('--no-exit-codes'));
  assert.ok(zizmor.args.includes(path.join(repoRoot, '.github', 'workflows')));

  const scanRoot = path.join(repoRoot, '.test-artifacts', 'projected-release');
  const gitleaks = standardToolCommand('gitleaks', repoRoot, { scanRoot });
  assert.equal(gitleaks.command, 'gitleaks');
  assert.deepEqual(gitleaks.args.slice(0, 2), ['dir', '--no-banner']);
  assert.ok(gitleaks.args.includes('--redact'));
  assert.ok(gitleaks.args.includes(scanRoot));
});

test('standard tool version contracts are exact and tool-specific', () => {
  assert.deepEqual(standardToolVersionCommand('actionlint'), { command: 'actionlint', args: ['-version'] });
  assert.deepEqual(standardToolVersionCommand('zizmor'), { command: 'zizmor', args: ['--version'] });
  assert.deepEqual(standardToolVersionCommand('gitleaks'), { command: 'gitleaks', args: ['version'] });
  assert.equal(standardToolVersionMatches('actionlint', '1.7.12'), true);
  assert.equal(standardToolVersionMatches('zizmor', 'zizmor 1.28.0'), true);
  assert.equal(standardToolVersionMatches('gitleaks', '8.30.1'), true);
  assert.equal(standardToolVersionMatches('gitleaks', '8.30.10'), false);
});

test('standard tool command planner rejects unknown tools and missing gitleaks source', () => {
  assert.throws(() => standardToolCommand('other', repoRoot), /unknown standard tool/i);
  assert.throws(() => standardToolCommand('gitleaks', repoRoot), /scanRoot/i);
});

test('aqua reader rejects a non-regular config path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpace-aqua-'));
  try {
    fs.mkdirSync(path.join(dir, 'aqua.yaml'));
    assert.throws(() => readAquaToolVersions(dir), /regular file/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('standard tooling preflight is optional locally and fail-closed when enforced', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpace-standard-preflight-'));
  try {
    fs.writeFileSync(path.join(dir, 'aqua.yaml'), aquaText([
      'rhysd/actionlint@v1.7.12',
      'zizmorcore/zizmor@v1.28.0',
      'gitleaks/gitleaks@v8.30.1',
    ]));
    fs.writeFileSync(path.join(dir, 'release-manifest.json'), JSON.stringify({ includePaths: [] }));
    const script = path.join(repoRoot, 'scripts', 'tooling-preflight.mjs');
    const optional = spawnSync(process.execPath, [script, '--standard-only', '--repo', dir], {
      cwd: repoRoot,
      env: { ...process.env, PATH: '' },
      encoding: 'utf8',
    });
    assert.equal(optional.status, 0, optional.stderr || optional.stdout);
    const optionalReport = JSON.parse(optional.stdout);
    assert.equal(optionalReport.status, 'pass');
    assert.equal(optionalReport.checks.filter((entry) => entry.status === 'skipped').length, 3);

    const enforced = spawnSync(process.execPath, [script, '--enforce-standard', '--repo', dir], {
      cwd: repoRoot,
      env: { ...process.env, PATH: '' },
      encoding: 'utf8',
    });
    assert.equal(enforced.status, 1, enforced.stderr || enforced.stdout);
    const enforcedReport = JSON.parse(enforced.stdout);
    assert.equal(enforcedReport.status, 'fail');
    assert.equal(enforcedReport.checks.filter((entry) => entry.required && entry.status === 'fail').length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
