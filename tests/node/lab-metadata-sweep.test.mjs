import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { repoRoot } from '../../scripts/lib/project-metadata.mjs';
import { assertCountMap, assertRecordCollection } from './evidence-test-helpers.mjs';

const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), 'utf8');
const readJson = (...parts) => JSON.parse(read(...parts));

test('metadata sweep records popular and random MCP packages without shipping downloads', () => {
  const sweep = readJson('eval', 'package-metadata-sweep.json');
  assert.equal(sweep.sandboxArtifactsExcluded, true);
  const npmRecords = assertRecordCollection(sweep, {
    recordsKey: 'npm',
    countKey: 'npmRecordCount',
  });
  const pypiRecords = assertRecordCollection(sweep, {
    recordsKey: 'pypi',
    countKey: 'pypiRecordCount',
  });
  const records = [...npmRecords, ...pypiRecords];
  assertCountMap(
    sweep.classifierBucketCounts,
    records,
    (record) => record.classifierBucket,
    'classifier buckets',
  );
  for (const bucket of [
    'local-browser-session',
    'local-browser-readonly',
    'remote-browser-session',
    'credential-external-mutating',
    'stateless-external-read',
  ]) {
    assert.ok(sweep.classifierBucketCounts[bucket] > 0, `missing classifier bucket ${bucket}`);
  }
  for (const record of records) {
    assert.ok(Array.isArray(record.metadataUsed) && record.metadataUsed.length > 0);
    assert.equal(typeof record.downloadedButNotExecuted, 'boolean');
    if (record.downloadedButNotExecuted) {
      assert.match(record.source, /pack|download/);
    } else {
      assert.equal(record.source, 'npm-view');
    }
  }
  assert.ok(sweep.evidenceLayerOrder.includes('safe initialize/tools-list probe for approved servers'));

  const names = new Set(npmRecords.map((record) => record.name));
  for (const required of [
    '@playwright/mcp',
    'chrome-devtools-mcp',
    'mcpbrowser',
    'sessionmcp',
    '@pipeworx/mcp-caniuse',
    '@notionhq/notion-mcp-server',
    '@supabase/mcp-server-supabase',
    '@phantom/mcp-server',
    '@n8n/mcp-browser',
    '@mcp-browser-kit/server',
    '@kazuph/mcp-browser-tabs',
    '@linatang/playwright-browser-manager-mcp',
  ]) {
    assert.ok(names.has(required), `missing metadata sweep record for ${required}`);
  }

  const releaseText = [read('eval', 'package-metadata-sweep.json'), read('eval', 'popular-server-corpus.json')].join('\n');
  const forbiddenSandboxPattern = new RegExp([`packages\\.applied-${'caas'}`, `arti${'factory'}`, `mcp-lab-${'downloads'}`, `\\.tgz`, `\\.whl`].join('|'));
  assert.doesNotMatch(releaseText, forbiddenSandboxPattern);
});

test('classifier source separates browser control, browser data, docs read, and SaaS admin', () => {
  const loader = read('src', 'server', 'loader.rs');
  assert.match(loader, /browser_data_only/);
  assert.match(loader, /browser_observation_only/);
  assert.match(loader, /browser-observation/);
  assert.match(loader, /host-readonly/);
  assert.match(loader, /remote-browser-session/);
  assert.match(loader, /documentation-lookup/);
  assert.match(loader, /external-read-api/);
  assert.match(loader, /project-analysis/);
  assert.match(loader, /network-database/);
  assert.match(loader, /db-connection/);
  assert.match(loader, /phantom/);
  assert.match(loader, /apify/);
  assert.match(loader, /state_class: "remote-session-stateful"/);
  assert.match(loader, /effect_class: "read-only"/);
});
