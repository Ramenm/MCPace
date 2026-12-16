import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseReleaseManifest, pathIsCoveredByRoots } from '../../scripts/lib/release-manifest.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');

const THREAT_MODEL_PATH = 'docs/security/deep-hardening-threat-model.md';
const ARCHITECTURE_PATH = 'docs/security/security-context-architecture.md';
const HANDOFF_PATHS = [
  'docs/superpowers/handoffs/03-http-mutation-auth.md',
  'docs/superpowers/handoffs/04-principal-bound-leases.md',
  'docs/superpowers/handoffs/05-central-ssrf-policy.md',
  'docs/superpowers/handoffs/06-approval-receipts.md',
];

const REQUIRED_HANDOFF_HEADINGS = [
  'Purpose',
  'Observed boundary',
  'Required invariant',
  'Interfaces and ownership',
  'Forbidden transitions',
  'Failing tests to add',
  'Implementation sequence',
  'Rollout',
  'Rollback',
  'Verification',
  'Closure evidence',
];

const REQUIRED_RUST_COMMANDS = [
  'cargo test --locked',
  'cargo test --locked -- --test-threads=1',
  'cargo fmt --check',
  'cargo clippy --all-targets -- -D warnings',
  'cargo build --release --locked',
];

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function markdownHeadings(content) {
  return content
    .split(/\r?\n/u)
    .map((line) => line.match(/^#{1,6}\s+(.+?)\s*$/u)?.[1] ?? null)
    .filter(Boolean);
}

function missingValues(content, values) {
  return values.filter((value) => !content.includes(value));
}

test('repository security threat model covers every trust boundary category', () => {
  const content = read(THREAT_MODEL_PATH);
  const headings = new Set(markdownHeadings(content));
  const required = [
    'Scope and evidence status',
    'System and assets',
    'Attacker-controlled entry points',
    'Trust boundaries',
    'Ambient authority and privileged sinks',
    'Security invariants',
    'Failure containment and recovery',
    'Release and supply-chain assumptions',
    'Observed gaps and deferred verification',
    'Repository identity',
  ];

  assert.deepEqual(missingValues([...headings].join('\n'), required), []);
  assert.deepEqual(
    missingValues(content, ['Observed', 'Inferred', 'Proposed', 'Repository: mcpace', 'Version: ']),
    [],
  );
});

test('security context architecture makes privileged authority explicit', () => {
  const content = read(ARCHITECTURE_PATH);
  const required = [
    'AuthenticatedPrincipal',
    'AuthenticatedTransport',
    'AuditContext',
    'SecurityContext',
    'AuthorizedMutation',
    'OwnedLease',
    'ValidatedOutboundTarget',
    'ConsumedApprovalReceipt',
    'ExecutionProfile',
    'No privileged operation accepts caller-provided authority directly.',
    'authorization before request-body admission',
    'consume before dispatch',
    'fail closed',
  ];

  assert.deepEqual(missingValues(content, required), []);
});

test('each security handoff is an implementation-ready acceptance contract', () => {
  for (const relativePath of HANDOFF_PATHS) {
    const content = read(relativePath);
    const headings = markdownHeadings(content);
    const missingHeadings = REQUIRED_HANDOFF_HEADINGS.filter(
      (heading) => !headings.includes(heading),
    );

    assert.deepEqual(missingHeadings, [], `${relativePath} is missing required sections`);
    assert.deepEqual(
      missingValues(content, [
        'AuthenticatedPrincipal',
        'AuditContext',
        'Source regex assertions do not close this task.',
        ...REQUIRED_RUST_COMMANDS,
      ]),
      [],
      `${relativePath} has an incomplete verification contract`,
    );
    assert.equal(/\b(?:TBD|TODO|FIXME|implement later)\b/iu.test(content), false, relativePath);
  }
});

test('specialized security types remain consistent across the architecture and handoffs', () => {
  const architecture = read(ARCHITECTURE_PATH);
  const requirements = new Map([
    [HANDOFF_PATHS[0], ['AuthorizedMutation', 'RouteAuthority']],
    [HANDOFF_PATHS[1], ['OwnedLease', 'LeaseEpoch']],
    [HANDOFF_PATHS[2], ['ValidatedOutboundTarget', 'OutboundPolicy']],
    [HANDOFF_PATHS[3], ['ConsumedApprovalReceipt', 'ApprovalReceiptId']],
  ]);

  for (const [relativePath, types] of requirements) {
    const handoff = read(relativePath);
    assert.deepEqual(missingValues(handoff, types), [], relativePath);
    assert.deepEqual(missingValues(architecture, types), [], ARCHITECTURE_PATH);
  }
});


test('public security architecture is included in the source release contract', () => {
  const manifest = parseReleaseManifest(JSON.parse(read('release-manifest.json')));
  for (const relativePath of [THREAT_MODEL_PATH, ARCHITECTURE_PATH]) {
    assert.equal(pathIsCoveredByRoots(relativePath, manifest.includePaths), true, relativePath);
  }
});
