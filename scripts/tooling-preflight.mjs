#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { commandExists, resultStatus, runCommand } from './lib/command-runner.mjs';
import { repoRoot as defaultRepoRoot } from './lib/project-metadata.mjs';
import {
  EXPECTED_STANDARD_TOOLS,
  readAquaToolVersions,
  standardToolCommand,
  standardToolVersionCommand,
  standardToolVersionMatches,
} from './lib/standard-tools.mjs';

const generatedParts = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  '.cache',
  '.pytest_cache',
  '__pycache__',
]);

function parseArgs(argv) {
  const options = {
    repoRoot: defaultRepoRoot,
    standardOnly: false,
    enforceStandard: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--standard-only') options.standardOnly = true;
    else if (token === '--enforce-standard') options.enforceStandard = true;
    else if (token === '--repo') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error('--repo requires a path');
      options.repoRoot = path.resolve(value);
      index += 1;
    } else if (token === '--help' || token === '-h') {
      process.stdout.write(
        'Usage: node scripts/tooling-preflight.mjs [--standard-only] [--enforce-standard] [--repo DIR]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${token}`);
    }
  }
  if (options.enforceStandard) options.standardOnly = true;
  return Object.freeze(options);
}

function shouldSkipScanPath(relativePath) {
  return relativePath.split(/[\\/]+/).some((part) => generatedParts.has(part));
}

function copyForScan(source, destination, relativePath) {
  if (shouldSkipScanPath(relativePath)) return;
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) return;
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const entry of fs
      .readdirSync(source, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const childRelative = path.posix.join(relativePath, entry.name);
      copyForScan(
        path.join(source, entry.name),
        path.join(destination, entry.name),
        childRelative,
      );
    }
    return;
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}

function releaseManifestPaths(repoRoot) {
  const manifestPath = path.join(repoRoot, 'release-manifest.json');
  const stat = fs.lstatSync(manifestPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`release manifest must be a regular file: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest.includePaths)) {
    throw new Error('release manifest includePaths must be an array');
  }
  return manifest.includePaths;
}

function prepareGitleaksScanSource(repoRoot, cleanupDirs) {
  const scanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpace-gitleaks-scan-'));
  cleanupDirs.push(scanRoot);
  for (const relativePath of releaseManifestPaths(repoRoot)) {
    if (
      typeof relativePath !== 'string' ||
      relativePath.length === 0 ||
      shouldSkipScanPath(relativePath)
    ) {
      continue;
    }
    const absoluteSource = path.resolve(repoRoot, relativePath);
    if (!absoluteSource.startsWith(`${repoRoot}${path.sep}`) && absoluteSource !== repoRoot) {
      throw new Error(`release manifest path escapes repository: ${relativePath}`);
    }
    if (!fs.existsSync(absoluteSource)) continue;
    copyForScan(
      absoluteSource,
      path.join(scanRoot, ...relativePath.split('/')),
      relativePath,
    );
  }
  return scanRoot;
}

function run(repoRoot, command, args, options = {}) {
  return runCommand(command, args, {
    cwd: options.cwd || repoRoot,
    env: options.env,
    localBin: options.localBin,
    root: repoRoot,
    timeoutMs: options.timeoutMs ?? 120_000,
  });
}

function detail(result) {
  return result.error || result.stderr.trim() || result.stdout.trim() || 'ok';
}

function checkFromResult(name, required, result, statusOptions = {}) {
  return {
    name,
    required,
    status: resultStatus(result, statusOptions),
    detail: detail(result),
    command: result.command,
  };
}

function skippedCheck(name, detailText, required = false) {
  return {
    name,
    required,
    status: required ? 'fail' : 'skipped',
    detail: detailText,
  };
}

function optionalToolCheck(repoRoot, { name, args, missing, statusOptions, timeoutMs }) {
  if (!commandExists(name, { includeLocalBin: true, root: repoRoot })) {
    return skippedCheck(name, missing);
  }
  return checkFromResult(
    name,
    false,
    run(repoRoot, name, args, { timeoutMs }),
    statusOptions,
  );
}

function readPinnedRustToolchain(repoRoot) {
  try {
    const text = fs.readFileSync(path.join(repoRoot, 'rust-toolchain.toml'), 'utf8');
    return text.match(/^channel\s*=\s*"([^"]+)"/m)?.[1] || 'pinned';
  } catch {
    return 'pinned';
  }
}

function optionalRustToolCheck(repoRoot, { name, args, expectedText, missing, timeoutMs }) {
  if (!commandExists(name, { includeLocalBin: true, root: repoRoot })) {
    return skippedCheck(name, missing);
  }
  const result = run(repoRoot, name, args, { timeoutMs });
  const status = resultStatus(result, { optional: true });
  const output = `${result.stdout}\n${result.stderr}`.trim();
  if (status === 'pass' && expectedText && !output.includes(expectedText)) {
    return {
      name,
      required: false,
      status: 'warn',
      detail: `installed, but version output does not match project pin: ${output || 'ok'}`,
      command: result.command,
    };
  }
  return { name, required: false, status, detail: detail(result), command: result.command };
}

function aquaConfigCheck(repoRoot) {
  try {
    const versions = readAquaToolVersions(repoRoot);
    return {
      name: 'aqua-config',
      required: true,
      status: 'pass',
      detail: Object.entries(versions)
        .map(([name, version]) => `${name}@${version}`)
        .join(', '),
    };
  } catch (error) {
    return {
      name: 'aqua-config',
      required: true,
      status: 'fail',
      detail: error?.message || String(error),
    };
  }
}

function standardToolChecks(repoRoot, options, cleanupDirs) {
  const checks = [aquaConfigCheck(repoRoot)];
  for (const name of Object.keys(EXPECTED_STANDARD_TOOLS)) {
    const required = options.enforceStandard;
    if (!commandExists(name, { includeLocalBin: true, root: repoRoot })) {
      checks.push(
        skippedCheck(
          name,
          `Install pinned tools from aqua.yaml with aqua; expected ${EXPECTED_STANDARD_TOOLS[name].version}.`,
          required,
        ),
      );
      continue;
    }

    const versionPlan = standardToolVersionCommand(name);
    const versionResult = run(repoRoot, versionPlan.command, versionPlan.args, {
      timeoutMs: 30_000,
    });
    const versionOutput = `${versionResult.stdout}\n${versionResult.stderr}`.trim();
    if (
      versionResult.status !== 'pass' ||
      !standardToolVersionMatches(name, versionOutput)
    ) {
      checks.push({
        name,
        required,
        status: required ? 'fail' : 'warn',
        detail:
          versionResult.status !== 'pass'
            ? detail(versionResult)
            : `installed version does not match ${EXPECTED_STANDARD_TOOLS[name].version}: ${versionOutput}`,
        command: versionResult.command,
      });
      continue;
    }

    const plan = standardToolCommand(name, repoRoot, {
      scanRoot: name === 'gitleaks'
        ? prepareGitleaksScanSource(repoRoot, cleanupDirs)
        : undefined,
    });
    const result = run(repoRoot, plan.command, plan.args, {
      timeoutMs: name === 'gitleaks' ? 180_000 : 120_000,
    });
    checks.push(
      checkFromResult(name, required, result, {
        optional: !required,
      }),
    );
  }
  return checks;
}

function fullToolChecks(repoRoot) {
  const pinnedRustToolchain = readPinnedRustToolchain(repoRoot);
  return [
    checkFromResult(
      'publint',
      true,
      run(repoRoot, 'publint', ['packages/npm/cli'], { localBin: true }),
    ),
    optionalRustToolCheck(repoRoot, {
      name: 'rustc',
      args: ['--version'],
      expectedText: pinnedRustToolchain,
      missing: `Install Rust ${pinnedRustToolchain} with rustup before running npm run check:rust.`,
    }),
    optionalRustToolCheck(repoRoot, {
      name: 'cargo',
      args: ['--version'],
      expectedText: pinnedRustToolchain,
      missing: `Install Cargo from the Rust ${pinnedRustToolchain} toolchain before refreshing Cargo.lock.`,
    }),
    optionalRustToolCheck(repoRoot, {
      name: 'rustfmt',
      args: ['--version'],
      expectedText: pinnedRustToolchain,
      missing: `Install rustfmt for Rust ${pinnedRustToolchain}: rustup component add rustfmt --toolchain ${pinnedRustToolchain}.`,
    }),
    optionalRustToolCheck(repoRoot, {
      name: 'cargo',
      args: ['clippy', '--version'],
      missing: `Install clippy for Rust ${pinnedRustToolchain}: rustup component add clippy --toolchain ${pinnedRustToolchain}.`,
    }),
    optionalToolCheck(repoRoot, {
      name: 'check-jsonschema',
      args: [
        '--schemafile',
        'schemas/mcpace-hub.schema.json',
        'examples/mcpace-hub.minimal.json',
        'examples/mcpace-hub.workstation.json',
      ],
      missing: 'Install with: python -m pip install check-jsonschema',
    }),
    optionalToolCheck(repoRoot, {
      name: 'osv-scanner',
      args: ['scan', '--experimental-offline', '--lockfile', 'package-lock.json'],
      missing: 'Install osv-scanner from google/osv-scanner for lockfile vulnerability scans.',
      statusOptions: { optional: true },
      timeoutMs: 30_000,
    }),
  ];
}

function summarize(checks) {
  const hardFailures = checks.filter(
    (check) => check.required && check.status !== 'pass',
  );
  const installedFailures = checks.filter(
    (check) => !check.required && check.status === 'fail',
  );
  const status =
    hardFailures.length > 0 || installedFailures.length > 0
      ? 'fail'
      : checks.some((check) => check.status === 'warn')
        ? 'warn'
        : 'pass';
  return { status, hardFailures, installedFailures };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const cleanupDirs = [];
  try {
    const checks = [
      ...standardToolChecks(options.repoRoot, options, cleanupDirs),
      ...(options.standardOnly ? [] : fullToolChecks(options.repoRoot)),
    ];
    const summary = summarize(checks);
    const payload = {
      schema: 'mcpace.toolingPreflight.v2',
      generatedAt: new Date().toISOString(),
      status: summary.status,
      mode: options.standardOnly ? 'standard-only' : 'full',
      enforcedStandardTools: options.enforceStandard,
      checks,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    if (summary.hardFailures.length > 0 || summary.installedFailures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    for (const dir of cleanupDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
}
