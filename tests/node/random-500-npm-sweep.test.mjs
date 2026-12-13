import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { repoRoot } from '../../scripts/lib/project-metadata.mjs';
import { assertCountMap, assertRecordCollection } from './evidence-test-helpers.mjs';

const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), 'utf8');
const readJson = (...parts) => JSON.parse(read(...parts));

test('random 500 npm MCP sweep records broad held-out coverage and evidence gaps', () => {
  const sweep = readJson('eval', 'random-500-npm-sweep.json');
  assert.equal(sweep.schema, 'mcpace.random500NpmSweep.v1');
  const records = assertRecordCollection(sweep);
  assert.equal(sweep.metadataFetched, records.length);
  assert.equal(
    sweep.packDryRunManifestsFetched,
    records.filter((record) => record.packDryRun).length,
  );
  assert.equal(
    sweep.downloadedTarballs,
    records.filter((record) => record.tarball).length,
  );
  assert.ok(sweep.packDryRunManifestsFetched >= sweep.downloadedTarballs);
  assert.ok(sweep.downloadedTarballs > 0);
  assert.equal(sweep.executedForeignCode, false);
  assert.equal(sweep.fetchedMetadataAndTarballManifestsOnly, true);
  assert.equal(sweep.packageTarballsExcludedFromRelease, true);
  assert.equal(
    sweep.fetchFailedCount,
    records.filter(
      (record) => !record.manifest || !record.actualByScript || !record.expectedByMetadataAudit,
    ).length,
  );
  assertCountMap(sweep.counts, records, (record) => record.verdict, 'verdict counts');
  assertCountMap(
    sweep.routingGroups,
    records,
    (record) => record.actualByScript.routingGroup,
    'actual routing groups',
  );
  assertCountMap(
    sweep.expectedRoutingGroups,
    records,
    (record) => record.expectedByMetadataAudit.routingGroup,
    'expected routing groups',
  );
  assert.equal(
    sweep.mismatchCount,
    records.filter((record) => !['match', 'match-unknown'].includes(record.verdict)).length,
  );
  assert.equal(sweep.conservativeMissCount, 0);
  assert.equal(
    sweep.unknownCount,
    records.filter(
      (record) => record.actualByScript.stateClass === 'unknown-conservative',
    ).length,
  );
  assert.equal(
    sweep.needsMoreSourcesCount,
    records.filter((record) => record.needsMoreSources === true).length,
  );
  assert.ok(sweep.unknownCount > 0);
  assert.ok(sweep.needsMoreSourcesCount > 0);

  for (const group of [
    'credential-provider',
    'browser',
    'database-connection',
    'dangerous-process',
    'external-read',
    'memory-context',
    'project-analysis',
    'project-filesystem',
    'transport-gateway',
    'unknown-source',
  ]) {
    assert.ok(sweep.routingGroups[group] > 0, `missing routing group ${group}`);
  }

  const weak = records.filter((record) => record.needsMoreSources);
  assert.ok(weak.some((record) => record.recommendedAdditionalEvidence?.includes('safe tools/list probe')));
});

test('runtime evidence source ledger explains how new random servers are classified', () => {
  const ledger = readJson('eval', 'runtime-evidence-sources.json');
  assert.match(ledger.schema, /^mcpace\.runtimeEvidenceSources\.v[123]$/);
  const ids = new Set(ledger.layers.map((layer) => layer.id));
  for (const id of [
    'client-config',
    'local-approved-catalog',
    'mcp-registry-server-json',
    'package-registry-metadata',
    'package-artifact-manifest',
    'safe-initialize-probe',
    'safe-tools-list-probe',
    'resources-prompts-probe',
    'runtime-observations',
  ]) {
    assert.ok(ids.has(id), `missing evidence layer ${id}`);
  }
  assert.match(ledger.policyRule, /Never relax unknown\/random servers/);
});
