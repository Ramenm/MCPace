import fs from 'node:fs';
import path from 'node:path';

export const EXPECTED_STANDARD_TOOLS = Object.freeze({
  actionlint: Object.freeze({ package: 'rhysd/actionlint', version: 'v1.7.12' }),
  zizmor: Object.freeze({ package: 'zizmorcore/zizmor', version: 'v1.28.0' }),
  gitleaks: Object.freeze({ package: 'gitleaks/gitleaks', version: 'v8.30.1' }),
});

const EXPECTED_PACKAGES = new Map(
  Object.values(EXPECTED_STANDARD_TOOLS).map((entry) => [entry.package, entry.version]),
);
const EXACT_VERSION = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function assertPlainOptions(options) {
  if (options === undefined) return {};
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('standard tool options must be a plain object');
  }
  const prototype = Object.getPrototypeOf(options);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError('standard tool options must be a plain object');
  }
  return options;
}

export function parseAquaToolVersions(text) {
  if (typeof text !== 'string') throw new TypeError('aqua config must be text');
  const packages = {};
  const packagePattern = /^\s*-\s+name:\s*([^\s@#]+)@([^\s#]+)\s*(?:#.*)?$/gm;
  for (const match of text.matchAll(packagePattern)) {
    const packageName = match[1];
    const version = match[2];
    if (Object.hasOwn(packages, packageName)) {
      throw new Error(`duplicate aqua package: ${packageName}`);
    }
    if (!EXPECTED_PACKAGES.has(packageName)) {
      throw new Error(`unexpected aqua package: ${packageName}`);
    }
    if (!EXACT_VERSION.test(version) || /^(?:latest|main|master|head)$/i.test(version)) {
      throw new Error(`aqua package ${packageName} must use an exact version`);
    }
    packages[packageName] = version;
  }

  for (const [packageName, expectedVersion] of EXPECTED_PACKAGES) {
    if (!Object.hasOwn(packages, packageName)) {
      throw new Error(`missing required aqua package: ${packageName}`);
    }
    if (packages[packageName] !== expectedVersion) {
      throw new Error(
        `aqua package ${packageName} must be pinned to ${expectedVersion}, got ${packages[packageName]}`,
      );
    }
  }
  return packages;
}

export function readAquaToolVersions(repoRoot) {
  const configPath = path.join(path.resolve(repoRoot), 'aqua.yaml');
  const stat = fs.lstatSync(configPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`aqua config must be a regular file: ${configPath}`);
  }
  return parseAquaToolVersions(fs.readFileSync(configPath, 'utf8'));
}

function workflowFiles(repoRoot) {
  const workflowRoot = path.join(repoRoot, '.github', 'workflows');
  const entries = fs.readdirSync(workflowRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => path.join(workflowRoot, entry.name))
    .sort(compareStrings);
}


export function standardToolVersionCommand(name) {
  if (!Object.hasOwn(EXPECTED_STANDARD_TOOLS, name)) {
    throw new Error(`unknown standard tool: ${name}`);
  }
  const args = name === 'actionlint' ? ['-version'] : name === 'gitleaks' ? ['version'] : ['--version'];
  return Object.freeze({ command: name, args: Object.freeze(args) });
}

export function standardToolVersionMatches(name, output) {
  if (!Object.hasOwn(EXPECTED_STANDARD_TOOLS, name)) {
    throw new Error(`unknown standard tool: ${name}`);
  }
  if (typeof output !== 'string') throw new TypeError('standard tool version output must be text');
  const expected = EXPECTED_STANDARD_TOOLS[name].version.replace(/^v/, '');
  const candidates = output.trim().matchAll(
    /(?:^|[^0-9])(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?=$|[^0-9])/g,
  );
  return [...candidates].some((match) => match[1] === expected);
}

export function standardToolCommand(name, repoRoot, rawOptions = undefined) {
  const root = path.resolve(repoRoot);
  const options = assertPlainOptions(rawOptions);
  if (!Object.hasOwn(EXPECTED_STANDARD_TOOLS, name)) {
    throw new Error(`unknown standard tool: ${name}`);
  }
  if (name === 'actionlint') {
    return Object.freeze({
      command: 'actionlint',
      args: Object.freeze([
        '-config-file',
        path.join(root, '.github', 'actionlint.yaml'),
        ...workflowFiles(root),
      ]),
      cwd: root,
    });
  }
  if (name === 'zizmor') {
    return Object.freeze({
      command: 'zizmor',
      args: Object.freeze([
        '--offline',
        '--color',
        'never',
        '--format',
        'plain',
        '--config',
        path.join(root, '.github', 'zizmor.yml'),
        path.join(root, '.github', 'workflows'),
      ]),
      cwd: root,
    });
  }
  if (typeof options.scanRoot !== 'string' || options.scanRoot.length === 0) {
    throw new Error('gitleaks standard tool command requires scanRoot');
  }
  const scanRoot = path.resolve(options.scanRoot);
  const args = ['dir', '--no-banner', '--redact'];
  const config = path.join(root, '.gitleaks.toml');
  if (fs.existsSync(config)) args.push('--config', config);
  args.push(scanRoot);
  return Object.freeze({
    command: 'gitleaks',
    args: Object.freeze(args),
    cwd: root,
  });
}
