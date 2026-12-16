import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanChildEnv } from './safe-child-env.mjs';

export const DETERMINISTIC_ZIP_ENCODER_PATH = fileURLToPath(
  new URL('../../tools/release/deterministic_zip.py', import.meta.url),
);

const MAX_ENCODER_OUTPUT_BYTES = 4 * 1024 * 1024;
const DEFAULT_ENCODER_TIMEOUT_MS = 10 * 60 * 1000;
const RESULT_FIELDS = Object.freeze([
  'schema',
  'status',
  'archivePath',
  'archiveSha256',
  'entryCount',
  'totalUncompressedBytes',
  'entries',
]);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

let cachedInterpreterKey = null;
let cachedInterpreter = null;

function interpreterCandidates() {
  const explicit = process.env.MCPACE_PYTHON;
  if (explicit) return [{ command: explicit, args: [], explicit: true }];
  if (process.platform === 'win32') {
    return [
      { command: 'python', args: [] },
      { command: 'py', args: ['-3'] },
      { command: 'python3', args: [] },
    ];
  }
  return [
    { command: 'python3', args: [] },
    { command: 'python', args: [] },
    { command: 'py', args: ['-3'] },
  ];
}

function encoderEnvironment() {
  return cleanChildEnv({
    PYTHONHASHSEED: '0',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    TZ: 'UTC',
  });
}

function assertEncoderScript() {
  const metadata = fs.lstatSync(DETERMINISTIC_ZIP_ENCODER_PATH);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`deterministic ZIP encoder must be a regular file: ${DETERMINISTIC_ZIP_ENCODER_PATH}`);
  }
}

export function resolvePythonInterpreterSync() {
  const cacheKey = `${process.platform}\0${process.env.MCPACE_PYTHON || ''}`;
  if (cachedInterpreterKey === cacheKey && cachedInterpreter) return cachedInterpreter;
  for (const candidate of interpreterCandidates()) {
    const result = spawnSync(candidate.command, [...candidate.args, '-c', 'import sys; print(sys.version_info[0])'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      shell: false,
      env: encoderEnvironment(),
    });
    if (result.status === 0 && result.stdout.trim() === '3') {
      const resolved = Object.freeze({
        command: candidate.command,
        args: Object.freeze([...candidate.args]),
      });
      cachedInterpreterKey = cacheKey;
      cachedInterpreter = resolved;
      return resolved;
    }
    if (candidate.explicit) {
      throw new Error(
        `MCPACE_PYTHON does not identify a working Python 3 interpreter: ${result.error?.message || result.stderr || candidate.command}`,
      );
    }
  }
  throw new Error('a Python 3 interpreter is required for deterministic ZIP encoding');
}

function assertExactResult(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('deterministic ZIP encoder returned an invalid result contract');
  }
  const keys = Object.keys(payload).sort();
  const expectedKeys = [...RESULT_FIELDS].sort();
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    throw new Error('deterministic ZIP encoder returned an invalid result contract with unknown or missing fields');
  }
  if (
    payload.schema !== 'mcpace.deterministicZipResult.v1'
    || payload.status !== 'pass'
    || typeof payload.archivePath !== 'string'
    || !path.isAbsolute(payload.archivePath)
    || typeof payload.archiveSha256 !== 'string'
    || !SHA256_PATTERN.test(payload.archiveSha256)
    || !Number.isSafeInteger(payload.entryCount)
    || payload.entryCount < 0
    || !Number.isSafeInteger(payload.totalUncompressedBytes)
    || payload.totalUncompressedBytes < 0
    || !Array.isArray(payload.entries)
    || payload.entries.length !== payload.entryCount
    || payload.entries.some((entry) => typeof entry !== 'string' || entry.length === 0)
    || new Set(payload.entries).size !== payload.entries.length
  ) {
    throw new Error('deterministic ZIP encoder returned an invalid result contract');
  }
}

function assertPlainRequest(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new TypeError('deterministic ZIP request must be an object');
  }
}

export function encodeDeterministicZipSync(request, options = {}) {
  assertPlainRequest(request);
  assertEncoderScript();
  const interpreter = options.interpreter ?? resolvePythonInterpreterSync();
  if (!interpreter || typeof interpreter.command !== 'string' || !Array.isArray(interpreter.args)) {
    throw new TypeError('deterministic ZIP interpreter must provide command and args');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_ENCODER_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60 * 60 * 1000) {
    throw new Error('deterministic ZIP encoder timeout must be a positive integer no greater than 3600000');
  }
  let input;
  try {
    input = `${JSON.stringify(request)}\n`;
  } catch (error) {
    throw new Error(`deterministic ZIP request is not serializable: ${error?.message || error}`);
  }
  const result = spawnSync(
    interpreter.command,
    [...interpreter.args, DETERMINISTIC_ZIP_ENCODER_PATH],
    {
      input,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_ENCODER_OUTPUT_BYTES,
      windowsHide: true,
      shell: false,
      env: encoderEnvironment(),
    },
  );
  if (result.error) {
    throw new Error(`deterministic ZIP encoder failed to execute: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || '').trim() || `exit status ${result.status}`;
    throw new Error(detail);
  }
  if (result.signal) {
    throw new Error(`deterministic ZIP encoder terminated by ${result.signal}`);
  }
  let payload;
  try {
    payload = JSON.parse(String(result.stdout || ''));
  } catch (error) {
    throw new Error(`deterministic ZIP encoder returned invalid JSON: ${error?.message || error}`);
  }
  assertExactResult(payload);
  return Object.freeze({
    ...payload,
    entries: Object.freeze([...payload.entries]),
  });
}
