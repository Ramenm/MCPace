import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

import { repoRoot } from '../../scripts/lib/project-metadata.mjs';

import {
  DETERMINISTIC_ZIP_ENCODER_PATH,
  encodeDeterministicZipSync,
  resolvePythonInterpreterSync,
} from '../../scripts/lib/zip-encoder.mjs';
import {
  ZIP_ENCODING_BACKEND,
  createZipFromDirectory,
  listZipEntryMetadata,
} from '../../scripts/lib/zip-writer.mjs';

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcpace-standard-zip-'));
}

function write(root, relativePath, contents, mode = 0o644) {
  const target = path.join(root, ...relativePath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents, { mode });
  fs.chmodSync(target, mode);
  return target;
}

function sha256(contents) {
  return crypto.createHash('sha256').update(contents).digest('hex');
}

function entry(sourcePath, archivePath, contents, mode) {
  const data = Buffer.from(contents);
  return {
    sourcePath,
    archivePath,
    mode: 0o100000 | mode,
    size: data.length,
    sha256: sha256(data),
  };
}

function request(sourceRoot, archivePath, entries, extra = {}) {
  return {
    schema: 'mcpace.deterministicZipRequest.v1',
    sourceRoot,
    archivePath,
    timestamp: [1980, 1, 1, 0, 0, 0],
    maxFileBytes: 1024 * 1024,
    maxTotalUncompressedBytes: 4 * 1024 * 1024,
    entries,
    ...extra,
  };
}

test('standard Python ZIP backend produces deterministic verifier-compatible bytes and modes', () => {
  const tmp = tempRoot();
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    write(source, 'data/config.json', '{}\n', 0o644);
    write(source, 'bin/tool', '#!/bin/sh\nexit 0\n', 0o755);
    const entries = [
      entry('data/config.json', 'root/data/config.json', '{}\n', 0o644),
      entry('bin/tool', 'root/bin/tool', '#!/bin/sh\nexit 0\n', 0o755),
    ];
    const first = path.join(tmp, 'first.zip');
    const second = path.join(tmp, 'second.zip');
    const firstResult = encodeDeterministicZipSync(request(source, first, entries));
    const secondResult = encodeDeterministicZipSync(request(source, second, [...entries].reverse()));

    assert.equal(firstResult.schema, 'mcpace.deterministicZipResult.v1');
    assert.equal(firstResult.status, 'pass');
    assert.deepEqual(firstResult.entries, ['root/bin/tool', 'root/data/config.json']);
    assert.deepEqual(fs.readFileSync(first), fs.readFileSync(second));

    const metadata = new Map(listZipEntryMetadata(first).map((item) => [item.name, item]));
    assert.equal(metadata.get('root/bin/tool').unixMode & 0o777, 0o755);
    assert.equal(metadata.get('root/data/config.json').unixMode & 0o777, 0o644);
    assert.equal(metadata.get('root/bin/tool').payloadSha256, sha256('#!/bin/sh\nexit 0\n'));
    assert.equal(metadata.get('root/data/config.json').payloadSha256, sha256('{}\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('standard ZIP encoder rejects stale content, duplicate paths, unknown fields and output inside input', () => {
  const tmp = tempRoot();
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    write(source, 'a.txt', 'a');
    const validEntry = entry('a.txt', 'root/a.txt', 'a', 0o644);

    assert.throws(
      () => encodeDeterministicZipSync(request(source, path.join(tmp, 'stale.zip'), [
        { ...validEntry, sha256: '0'.repeat(64) },
      ])),
      /digest|sha256|changed|stale/i,
    );
    assert.throws(
      () => encodeDeterministicZipSync(request(source, path.join(tmp, 'duplicate.zip'), [
        validEntry,
        { ...validEntry },
      ])),
      /duplicate/i,
    );
    assert.throws(
      () => encodeDeterministicZipSync(request(source, path.join(tmp, 'unknown.zip'), [validEntry], {
        unexpected: true,
      })),
      /unknown|unexpected/i,
    );
    assert.throws(
      () => encodeDeterministicZipSync(request(source, path.join(source, 'inside.zip'), [validEntry])),
      /archive.*source|output.*input|inside/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('standard ZIP encoder refuses symlink source entries instead of following them', () => {
  const tmp = tempRoot();
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    write(source, 'target.txt', 'secret');
    try {
      fs.symlinkSync('target.txt', path.join(source, 'link.txt'));
    } catch {
      return;
    }
    assert.throws(
      () => encodeDeterministicZipSync(request(source, path.join(tmp, 'link.zip'), [
        entry('link.txt', 'root/link.txt', 'secret', 0o644),
      ])),
      /symbolic|symlink|regular/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});


test('standard ZIP encoder rejects cross-platform path collisions and extended Windows device names', () => {
  const tmp = tempRoot();
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    write(source, 'a.txt', 'a');
    const baseEntry = entry('a.txt', 'root/App.txt', 'a', 0o644);
    assert.throws(
      () => encodeDeterministicZipSync(request(source, path.join(tmp, 'collision.zip'), [
        baseEntry,
        { ...baseEntry, archivePath: 'root/app.txt' },
      ])),
      /collision|portable|duplicate/i,
    );
    for (const deviceName of ['CONIN$.txt', 'CLOCK$.txt', 'COM¹.txt']) {
      assert.throws(
        () => encodeDeterministicZipSync(request(source, path.join(tmp, `${deviceName}.zip`), [
          { ...baseEntry, archivePath: `root/${deviceName}` },
        ])),
        /reserved|device|portable/i,
        deviceName,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Python encoder protocol fails closed on malformed JSON without producing an archive', () => {
  const python = resolvePythonInterpreterSync();
  const result = spawnSync(python.command, [...python.args, DETERMINISTIC_ZIP_ENCODER_PATH], {
    input: '{',
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /deterministic ZIP encoder failed/i);
  assert.equal(result.stdout, '');
});


test('JavaScript adapter rejects malformed or overbroad encoder receipts', () => {
  const tmp = tempRoot();
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    write(source, 'a.txt', 'a');
    const archive = path.join(tmp, 'archive.zip');
    const fake = path.join(tmp, 'fake-encoder.mjs');
    fs.writeFileSync(fake, `process.stdout.write(JSON.stringify({
      schema: 'mcpace.deterministicZipResult.v1',
      status: 'pass',
      archivePath: ${JSON.stringify(archive)},
      archiveSha256: '${'0'.repeat(64)}',
      entryCount: 1,
      totalUncompressedBytes: 1,
      entries: ['root/a.txt'],
      unexpected: true,
    }));
`);
    assert.throws(
      () => encodeDeterministicZipSync(
        request(source, archive, [entry('a.txt', 'root/a.txt', 'a', 0o644)]),
        { interpreter: { command: process.execPath, args: [fake] } },
      ),
      /invalid result contract|unknown|unexpected/i,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createZipFromDirectory exposes the standard zipfile backend without changing its public contract', () => {
  const tmp = tempRoot();
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    write(source, 'b.txt', 'b');
    write(source, 'a.txt', 'a');
    const archive = path.join(tmp, 'archive.zip');
    assert.equal(ZIP_ENCODING_BACKEND, 'python-stdlib-zipfile');
    assert.deepEqual(createZipFromDirectory(source, archive, {
      rootName: 'root',
      date: new Date(0),
    }), ['root/a.txt', 'root/b.txt']);
    assert.deepEqual(
      listZipEntryMetadata(archive).map((item) => item.name),
      ['root/a.txt', 'root/b.txt'],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});



test('standard ZIP backend preserves empty-directory archives', () => {
  const tmp = tempRoot();
  try {
    const source = path.join(tmp, 'source');
    fs.mkdirSync(source);
    const archive = path.join(tmp, 'empty.zip');
    assert.deepEqual(createZipFromDirectory(source, archive, {
      rootName: 'root',
      date: new Date(0),
    }), []);
    assert.deepEqual(listZipEntryMetadata(archive), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CI and release profiles pin the Python runtime and ship the standard encoder', () => {
  assert.equal(fs.readFileSync(path.join(repoRoot, '.python-version'), 'utf8').trim(), '3.13.5');

  for (const manifestName of ['release-manifest.json', 'release-manifest.core.json']) {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, manifestName), 'utf8'));
    for (const requiredPath of [
      '.python-version',
      'scripts/lib/zip-encoder.mjs',
      'tools/release/deterministic_zip.py',
    ]) {
      assert.equal(
        manifest.includePaths.includes(requiredPath),
        true,
        `${manifestName} must include ${requiredPath}`,
      );
    }
  }

  const action = 'actions/setup-python@a309ff8b426b58ec0e2a45f0f869d46889d02405';
  for (const workflowName of [
    'ci.yml',
    'linux-auto.yml',
    'performance.yml',
    'platform-proof.yml',
    'publish-npm.yml',
    'release-dry-run.yml',
    'release.yml',
  ]) {
    const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', workflowName), 'utf8');
    const nodeSetups = workflow.split('actions/setup-node@').length - 1;
    const pythonSetups = workflow.split(action).length - 1;
    const pinnedFiles = workflow.split('python-version-file: .python-version').length - 1;
    assert.equal(pythonSetups, nodeSetups, `${workflowName} must pin Python beside every Node setup`);
    assert.equal(pinnedFiles, nodeSetups, `${workflowName} must use .python-version in every Python setup`);
  }
});
