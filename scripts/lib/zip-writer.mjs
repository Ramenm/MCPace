import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { readRegularFileStableSync } from './atomic-fs.mjs';
import { encodeDeterministicZipSync } from './zip-encoder.mjs';

const UTF8_FLAG = 0x0800;
const STORED_METHOD = 0;
const DEFLATE_METHOD = 8;
const ENCRYPTED_FLAG = 0x0001;
const DEFLATE_OPTION_FLAGS = 0x0006;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const STRONG_ENCRYPTION_FLAG = 0x0040;
const CENTRAL_DIRECTORY_ENCRYPTION_FLAG = 0x2000;
const DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_REGULAR_FILE_TYPE = 0o100000;
const UNIX_DIRECTORY_FILE_TYPE = 0o040000;
const DOS_DIRECTORY_ATTRIBUTE = 0x10;
const UNIX_HOST_SYSTEM = 3;

export const ZIP_ENCODING_BACKEND = 'python-stdlib-zipfile';

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizedZipTimestamp(value = new Date(0)) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('ZIP date must be a valid Date');
  }
  const year = Math.max(1980, Math.min(2107, value.getUTCFullYear()));
  const month = value.getUTCMonth() + 1;
  const day = value.getUTCDate();
  const hour = value.getUTCHours();
  const minute = value.getUTCMinutes();
  const second = Math.floor(value.getUTCSeconds() / 2) * 2;
  return [year, month, day, hour, minute, second];
}

function normalizeZipPath(value) {
  return String(value).split(/[\\/]+/).join('/').replace(/^\/+/, '');
}

const WINDOWS_RESERVED_SEGMENT =
  /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\..*)?$/i;
const WINDOWS_INVALID_PATH_CHARACTERS = /[<>:\"|?*]/;

export function portableZipPathIssue(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return 'must not be empty';
  }
  if (/^[\\/]/.test(value) || path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)) {
    return 'must be relative';
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    return 'must not contain control characters';
  }
  const parts = value.split(/[\\/]/);
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    return 'must not contain empty, . or .. path segments';
  }
  for (const part of parts) {
    if (WINDOWS_INVALID_PATH_CHARACTERS.test(part)) {
      return `segment contains a Windows-invalid portable character: ${part}`;
    }
    if (part.endsWith(' ') || part.endsWith('.')) {
      return `segment has a trailing space or dot: ${part}`;
    }
    if (WINDOWS_RESERVED_SEGMENT.test(part)) {
      return `segment uses a Windows reserved device name: ${part}`;
    }
    if (Buffer.byteLength(part, 'utf8') > 255) {
      return `segment exceeds 255 UTF-8 bytes: ${part}`;
    }
  }
  return null;
}

function portableZipPathKey(value) {
  return value
    .split(/[\\/]/)
    .map((part) => part.normalize('NFC').toLocaleLowerCase('en-US'))
    .join('/');
}

export function analyzePortableZipPaths(paths) {
  if (!Array.isArray(paths)) throw new TypeError('ZIP path analysis input must be an array');
  const issues = [];
  const byKey = new Map();
  for (const value of paths) {
    const issue = portableZipPathIssue(value);
    if (issue) issues.push({ path: String(value), reason: issue });
    if (typeof value !== 'string' || value.length === 0) continue;
    const key = portableZipPathKey(value);
    const values = byKey.get(key) || new Set();
    values.add(value);
    byKey.set(key, values);
  }
  const collisions = [...byKey.entries()]
    .map(([key, values]) => ({ key, paths: [...values].sort() }))
    .filter((entry) => entry.paths.length > 1)
    .sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0);
  return {
    issues: issues.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0),
    collisions,
  };
}

function validateSafeZipPath(value, label = 'ZIP path') {
  const issue = portableZipPathIssue(value);
  if (issue) throw new Error(`${label} ${issue}`);
}

function inspectZipEntryPath(value, label = 'ZIP entry path') {
  const isDirectory = typeof value === 'string' && value.endsWith('/');
  const logicalPath = isDirectory ? value.slice(0, -1) : value;
  validateSafeZipPath(logicalPath, label);
  return { isDirectory, logicalPath };
}

function validateZipEntryType({
  name,
  isDirectory,
  hostSystem,
  externalAttributes,
}) {
  const unixMode = (externalAttributes >>> 16) & 0xffff;
  const unixType = unixMode & UNIX_FILE_TYPE_MASK;
  const dosDirectory = (externalAttributes & DOS_DIRECTORY_ATTRIBUTE) !== 0;

  if (
    hostSystem === UNIX_HOST_SYSTEM &&
    unixType !== 0 &&
    unixType !== UNIX_REGULAR_FILE_TYPE &&
    unixType !== UNIX_DIRECTORY_FILE_TYPE
  ) {
    throw new Error(`ZIP symbolic-link or special-file entry type is not supported: ${name}`);
  }
  if (isDirectory && unixType === UNIX_REGULAR_FILE_TYPE) {
    throw new Error(`ZIP directory entry conflicts with regular-file Unix attributes: ${name}`);
  }
  if (!isDirectory && (unixType === UNIX_DIRECTORY_FILE_TYPE || dosDirectory)) {
    throw new Error(`ZIP file entry conflicts with directory attributes: ${name}`);
  }
}

function walkFiles(root) {
  const result = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      const relative = normalizeZipPath(path.relative(root, full));
      if (stat.isSymbolicLink()) {
        throw new Error(`refusing to archive symbolic link entry: ${relative}`);
      }
      if (stat.isDirectory()) {
        stack.push(full);
      } else if (stat.isFile()) {
        result.push(full);
      } else {
        throw new Error(`refusing to archive non-regular entry: ${relative}`);
      }
    }
  }
  return result.sort((left, right) => normalizeZipPath(path.relative(root, left)).localeCompare(normalizeZipPath(path.relative(root, right))));
}

function unixModeForZip(stat) {
  const rawMode = typeof stat.mode === 'bigint' ? stat.mode : BigInt(stat.mode);
  const fileType = Number(rawMode & 0o170000n) || 0o100000;
  const fileMode = Number(rawMode & 0o777n);
  return fileType | fileMode;
}

function normalizeModeOverrides(value) {
  if (value === undefined) return new Map();
  const entries = value instanceof Map
    ? [...value.entries()]
    : value && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value)
      : null;
  if (!entries) {
    throw new TypeError('ZIP modeOverrides must be a Map or plain object');
  }
  const result = new Map();
  for (const [rawPath, rawMode] of entries) {
    validateSafeZipPath(rawPath, 'ZIP mode override path');
    const relative = normalizeZipPath(rawPath);
    if (result.has(relative)) {
      throw new Error(`duplicate ZIP mode override after normalization: ${relative}`);
    }
    if (!Number.isSafeInteger(rawMode) || rawMode < 0 || rawMode > 0o777) {
      throw new Error(`ZIP mode override for ${relative} must be permission bits between 0000 and 0777`);
    }
    result.set(relative, rawMode);
  }
  return result;
}

function unixModeWithOverride(stat, override) {
  if (override === undefined) return unixModeForZip(stat);
  return 0o100000 | override;
}

export function createZipFromDirectory(sourceRoot, archivePath, options = {}) {
  const absoluteSourceRoot = path.resolve(sourceRoot);
  const absoluteArchivePath = path.resolve(archivePath);
  const rawRootName = String(options.rootName || path.basename(absoluteSourceRoot));
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalUncompressedBytes = options.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0 || maxFileBytes > MAX_UINT32) {
    throw new Error(`ZIP maxFileBytes must be a positive safe integer no greater than ${MAX_UINT32}`);
  }
  if (!Number.isSafeInteger(maxTotalUncompressedBytes) || maxTotalUncompressedBytes <= 0 || maxTotalUncompressedBytes > MAX_UINT32) {
    throw new Error(`ZIP maxTotalUncompressedBytes must be a positive safe integer no greater than ${MAX_UINT32}`);
  }
  validateSafeZipPath(rawRootName, 'ZIP root name');
  const rootName = normalizeZipPath(rawRootName);
  const timestamp = normalizedZipTimestamp(options.date ?? new Date(0));
  const modeOverrides = normalizeModeOverrides(options.modeOverrides);
  const usedModeOverrides = new Set();
  const entries = [];
  const seenPaths = new Set();
  let totalUncompressedBytes = 0;

  for (const absolutePath of walkFiles(absoluteSourceRoot)) {
    const rawRelative = path.relative(absoluteSourceRoot, absolutePath);
    validateSafeZipPath(rawRelative, 'ZIP entry path');
    const relative = normalizeZipPath(rawRelative);
    const modeOverride = modeOverrides.get(relative);
    if (modeOverride !== undefined) usedModeOverrides.add(relative);
    const { data, stat } = readRegularFileStableSync(absolutePath, { maxBytes: maxFileBytes });
    totalUncompressedBytes += data.length;
    if (totalUncompressedBytes > maxTotalUncompressedBytes) {
      throw new Error(`ZIP input exceeds maximum total uncompressed size of ${maxTotalUncompressedBytes} bytes`);
    }
    const zipPath = `${rootName}/${relative}`;
    if (seenPaths.has(zipPath)) {
      throw new Error(`duplicate ZIP entry path after normalization: ${zipPath}`);
    }
    seenPaths.add(zipPath);
    const mode = unixModeWithOverride(stat, modeOverride);
    entries.push({
      sourcePath: relative,
      archivePath: zipPath,
      mode,
      size: data.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
    });
  }

  const staleModeOverrides = [...modeOverrides.keys()]
    .filter((relative) => !usedModeOverrides.has(relative))
    .sort();
  if (staleModeOverrides.length > 0) {
    throw new Error(`ZIP mode override paths are missing from the source tree: ${staleModeOverrides.join(', ')}`);
  }

  const expectedNames = entries.map((entry) => entry.archivePath).sort();
  const result = encodeDeterministicZipSync({
    schema: 'mcpace.deterministicZipRequest.v1',
    sourceRoot: absoluteSourceRoot,
    archivePath: absoluteArchivePath,
    timestamp,
    maxFileBytes,
    maxTotalUncompressedBytes,
    entries,
  });
  if (result.archivePath !== absoluteArchivePath) {
    throw new Error('deterministic ZIP encoder returned an unexpected archive path');
  }
  if (result.entryCount !== expectedNames.length || result.totalUncompressedBytes !== totalUncompressedBytes) {
    throw new Error('deterministic ZIP encoder returned inconsistent aggregate metadata');
  }
  if (result.entries.length !== expectedNames.length || result.entries.some((name, index) => name !== expectedNames[index])) {
    throw new Error('deterministic ZIP encoder returned an inconsistent entry inventory');
  }
  const archiveData = readRegularFileStableSync(absoluteArchivePath, { maxBytes: MAX_UINT32 }).data;
  const archiveSha256 = crypto.createHash('sha256').update(archiveData).digest('hex');
  if (archiveSha256 !== result.archiveSha256) {
    throw new Error('deterministic ZIP encoder returned a stale archive SHA-256');
  }
  const metadata = parseZipEntryMetadata(archiveData, {
    maxEntryUncompressedBytes: maxFileBytes,
    maxTotalUncompressedBytes,
  }).filter((entry) => !entry.isDirectory);
  if (metadata.length !== entries.length) {
    throw new Error('deterministic ZIP archive contains an inconsistent entry count');
  }
  const expectedByPath = new Map(entries.map((entry) => [entry.archivePath, entry]));
  for (const actual of metadata) {
    const expected = expectedByPath.get(actual.name);
    if (!expected) throw new Error(`deterministic ZIP archive contains an unexpected entry: ${actual.name}`);
    if (actual.unixMode !== expected.mode) {
      throw new Error(`deterministic ZIP archive mode differs for ${actual.name}`);
    }
    if (actual.uncompressedSize !== expected.size || actual.payloadSha256 !== expected.sha256) {
      throw new Error(`deterministic ZIP archive payload differs for ${actual.name}`);
    }
  }
  return expectedNames;
}

function findEndOfCentralDirectory(buffer) {
  const minimumSize = 22;
  if (buffer.length < minimumSize) {
    throw new Error('ZIP end of central directory was not found');
  }
  const searchStart = Math.max(0, buffer.length - MAX_UINT16 - minimumSize);
  const candidates = [];
  for (let offset = buffer.length - minimumSize; offset >= searchStart; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + minimumSize + commentLength === buffer.length) {
      candidates.push(offset);
    }
  }
  if (candidates.length === 0) {
    throw new Error('ZIP end of central directory was not found with a valid comment boundary');
  }
  if (candidates.length > 1) {
    throw new Error('ZIP contains multiple valid end of central directory records');
  }
  return candidates[0];
}

function assertClassicEocd(buffer, eocd) {
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || centralDisk !== 0) {
    throw new Error('ZIP must use a single-disk central directory');
  }
  if (entriesOnDisk === MAX_UINT16 || totalEntries === MAX_UINT16 || centralSize === MAX_UINT32 || centralOffset === MAX_UINT32) {
    throw new Error('ZIP64 archives are not supported');
  }
  if (entriesOnDisk !== totalEntries) {
    throw new Error('ZIP entry counts differ between disk and archive totals');
  }
  if (centralOffset > eocd || centralSize > eocd - centralOffset) {
    throw new Error('ZIP central directory size or offset points outside the archive boundary');
  }
  if (centralOffset + centralSize !== eocd) {
    throw new Error('ZIP central directory size does not match the EOCD boundary');
  }
  return { count: totalEntries, centralOffset, centralSize, centralEnd: eocd };
}

export function validateUniqueZipEntryNames(entries) {
  const seen = new Set();
  const logicalNames = new Map();
  for (const entry of entries) {
    const name = typeof entry === 'string' ? entry : entry?.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error('ZIP entry name must not be empty');
    }
    if (seen.has(name)) throw new Error(`duplicate ZIP entry name: ${name}`);
    seen.add(name);
    const logicalName = name.endsWith('/') ? name.slice(0, -1) : name;
    const previous = logicalNames.get(logicalName);
    if (previous !== undefined && previous !== name) {
      throw new Error(`ZIP file/directory entry name collision: ${previous} and ${name}`);
    }
    logicalNames.set(logicalName, name);
  }
  return true;
}

function verificationLimit(value, fallback, label) {
  const resolved = value === undefined ? fallback : value;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
  return resolved;
}

function decodeZipEntryName(nameBytes, flags) {
  if ((flags & UTF8_FLAG) === 0) {
    if (nameBytes.some((byte) => byte >= 0x80)) {
      throw new Error('ZIP non-ASCII entry names require the UTF-8 flag');
    }
    return nameBytes.toString('ascii');
  }
  const decoded = nameBytes.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(nameBytes)) {
    throw new Error('ZIP entry name contains invalid UTF-8 bytes');
  }
  return decoded;
}

function validateZipFlags(flags, method, name) {
  if ((flags & ENCRYPTED_FLAG) !== 0) {
    throw new Error(`encrypted ZIP entries are not supported: ${name}`);
  }
  if ((flags & DATA_DESCRIPTOR_FLAG) !== 0) {
    throw new Error(`ZIP data descriptors are not supported: ${name}`);
  }
  if ((flags & STRONG_ENCRYPTION_FLAG) !== 0 || (flags & CENTRAL_DIRECTORY_ENCRYPTION_FLAG) !== 0) {
    throw new Error(`ZIP encryption flags are not supported: ${name}`);
  }
  const allowed = UTF8_FLAG | DEFLATE_OPTION_FLAGS;
  const unsupported = flags & ~allowed;
  if (unsupported !== 0) {
    throw new Error(`unsupported ZIP general-purpose flags 0x${unsupported.toString(16)} for ${name}`);
  }
  if (method !== DEFLATE_METHOD && (flags & DEFLATE_OPTION_FLAGS) !== 0) {
    throw new Error(`ZIP deflate option flags require deflate compression: ${name}`);
  }
}

function validateCompressionMethod(method, name) {
  if (method !== STORED_METHOD && method !== DEFLATE_METHOD) {
    throw new Error(`unsupported ZIP compression method ${method} for ${name}`);
  }
}

function validateLocalHeader(buffer, entry, centralOffset) {
  const localOffset = entry.localHeaderOffset;
  if (localOffset === MAX_UINT32) throw new Error(`ZIP64 local header offset is not supported for ${entry.name}`);
  if (localOffset + 30 > centralOffset || localOffset + 30 > buffer.length) {
    throw new Error(`ZIP local header offset points outside the archive for ${entry.name}`);
  }
  if (buffer.readUInt32LE(localOffset) !== 0x04034b50) {
    throw new Error(`invalid ZIP local file header for ${entry.name}`);
  }
  const localFlags = buffer.readUInt16LE(localOffset + 6);
  const localMethod = buffer.readUInt16LE(localOffset + 8);
  const localCrc = buffer.readUInt32LE(localOffset + 14);
  const localCompressedSize = buffer.readUInt32LE(localOffset + 18);
  const localUncompressedSize = buffer.readUInt32LE(localOffset + 22);
  const localNameLength = buffer.readUInt16LE(localOffset + 26);
  const localExtraLength = buffer.readUInt16LE(localOffset + 28);
  const localHeaderEnd = localOffset + 30 + localNameLength + localExtraLength;
  if (localHeaderEnd > centralOffset || localHeaderEnd > buffer.length) {
    throw new Error(`truncated ZIP local file header for ${entry.name}`);
  }
  const localNameBytes = buffer.subarray(localOffset + 30, localOffset + 30 + localNameLength);
  if (!localNameBytes.equals(entry.nameBytes)) {
    throw new Error(`ZIP central and local entry names differ for ${entry.name}`);
  }
  for (const [label, localValue, centralValue] of [
    ['flags', localFlags, entry.flags],
    ['compression method', localMethod, entry.compressionMethod],
    ['CRC', localCrc, entry.crc],
    ['compressed size', localCompressedSize, entry.compressedSize],
    ['uncompressed size', localUncompressedSize, entry.uncompressedSize],
  ]) {
    if (localValue !== centralValue) {
      throw new Error(`ZIP local and central ${label} differ for ${entry.name}`);
    }
  }
  const dataEnd = localHeaderEnd + entry.compressedSize;
  if (dataEnd > centralOffset || dataEnd > buffer.length) {
    throw new Error(`ZIP compressed data range exceeds the archive boundary for ${entry.name}`);
  }
  return {
    rangeStart: localOffset,
    rangeEnd: dataEnd,
    dataStart: localHeaderEnd,
    dataEnd,
  };
}

function verifyZipPayload(buffer, entry, layout, maxEntryUncompressedBytes) {
  if (entry.uncompressedSize > maxEntryUncompressedBytes) {
    throw new Error(
      `ZIP entry exceeds the per-entry uncompressed limit of ${maxEntryUncompressedBytes} bytes: ${entry.name}`,
    );
  }
  const compressed = buffer.subarray(layout.dataStart, layout.dataEnd);
  let data;
  if (entry.compressionMethod === STORED_METHOD) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(`stored ZIP entry sizes differ for ${entry.name}`);
    }
    data = compressed;
  } else {
    try {
      const inflated = inflateRawSync(compressed, {
        info: true,
        maxOutputLength: Math.max(1, entry.uncompressedSize),
      });
      data = inflated.buffer;
      if (inflated.engine.bytesWritten !== compressed.length) {
        throw new Error(
          `deflate stream consumed ${inflated.engine.bytesWritten} of ${compressed.length} compressed bytes`,
        );
      }
    } catch (error) {
      throw new Error(`ZIP payload decompression failed for ${entry.name}: ${error?.message || error}`);
    }
  }
  if (data.length !== entry.uncompressedSize) {
    throw new Error(
      `ZIP payload size differs for ${entry.name}: expected ${entry.uncompressedSize}, got ${data.length}`,
    );
  }
  const actualCrc = crc32(data);
  if (actualCrc !== entry.crc) {
    throw new Error(
      `ZIP payload CRC differs for ${entry.name}: expected ${entry.crc}, got ${actualCrc}`,
    );
  }
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function parseZipEntryMetadata(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer)) throw new TypeError('ZIP input must be a Buffer');
  const maxEntryUncompressedBytes = verificationLimit(
    options.maxEntryUncompressedBytes,
    DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES,
    'ZIP maxEntryUncompressedBytes',
  );
  const maxTotalUncompressedBytes = verificationLimit(
    options.maxTotalUncompressedBytes,
    DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES,
    'ZIP maxTotalUncompressedBytes',
  );
  const eocd = findEndOfCentralDirectory(buffer);
  const { count, centralOffset, centralEnd } = assertClassicEocd(buffer, eocd);
  const entries = [];
  let offset = centralOffset;
  let totalUncompressedBytes = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset + 46 > centralEnd) {
      throw new Error(`truncated ZIP central directory header at offset ${offset}`);
    }
    if (buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error(`invalid ZIP central directory header at offset ${offset}`);
    }
    const versionMadeBy = buffer.readUInt16LE(offset + 4);
    const flags = buffer.readUInt16LE(offset + 8);
    const compressionMethod = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const diskStart = buffer.readUInt16LE(offset + 34);
    const externalAttributes = buffer.readUInt32LE(offset + 38);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    if (compressedSize === MAX_UINT32 || uncompressedSize === MAX_UINT32 || localHeaderOffset === MAX_UINT32 || diskStart === MAX_UINT16) {
      throw new Error('ZIP64 central directory entries are not supported');
    }
    if (diskStart !== 0) {
      throw new Error('ZIP central directory entry references another disk');
    }
    const entryEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > centralEnd) {
      throw new Error(`truncated ZIP central directory entry at offset ${offset}`);
    }
    const nameBytes = buffer.subarray(offset + 46, offset + 46 + nameLength);
    const name = decodeZipEntryName(nameBytes, flags);
    const { isDirectory } = inspectZipEntryPath(name, 'ZIP entry path');
    const hostSystem = versionMadeBy >>> 8;
    const unixMode = (externalAttributes >>> 16) & 0xffff;
    validateZipEntryType({ name, isDirectory, hostSystem, externalAttributes });
    validateCompressionMethod(compressionMethod, name);
    validateZipFlags(flags, compressionMethod, name);
    if (
      isDirectory &&
      (crc !== 0 || compressedSize !== 0 || uncompressedSize !== 0)
    ) {
      throw new Error(`ZIP directory entry must have an empty zero-sized payload: ${name}`);
    }
    if (isDirectory && compressionMethod !== STORED_METHOD) {
      throw new Error(`ZIP directory entry must use stored compression: ${name}`);
    }
    totalUncompressedBytes += uncompressedSize;
    if (!Number.isSafeInteger(totalUncompressedBytes) || totalUncompressedBytes > maxTotalUncompressedBytes) {
      throw new Error(
        `ZIP entries exceed the aggregate uncompressed limit of ${maxTotalUncompressedBytes} bytes`,
      );
    }
    const entry = {
      name,
      nameBytes,
      hostSystem,
      externalAttributes,
      unixMode,
      flags,
      compressionMethod,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory,
    };
    entries.push(entry);
    offset = entryEnd;
  }
  if (offset !== centralEnd) {
    throw new Error('ZIP central directory size does not match parsed entries');
  }
  validateUniqueZipEntryNames(entries);
  const layouts = entries.map((entry) => ({ entry, ...validateLocalHeader(buffer, entry, centralOffset) }));
  const sortedLayouts = [...layouts].sort((left, right) => left.rangeStart - right.rangeStart);
  for (let index = 1; index < sortedLayouts.length; index += 1) {
    const previous = sortedLayouts[index - 1];
    const current = sortedLayouts[index];
    if (current.rangeStart < previous.rangeEnd) {
      throw new Error(
        `ZIP local entry ranges overlap: ${previous.entry.name} and ${current.entry.name}`,
      );
    }
  }
  for (const layout of layouts) {
    layout.entry.payloadSha256 = verifyZipPayload(
      buffer,
      layout.entry,
      layout,
      maxEntryUncompressedBytes,
    );
  }
  return entries.map(({ nameBytes, ...entry }) => entry);
}

export function listZipEntryMetadata(archivePath, options = {}) {
  return parseZipEntryMetadata(fs.readFileSync(archivePath), options);
}

export function listZipEntries(archivePath, options = {}) {
  return listZipEntryMetadata(archivePath, options)
    .filter((entry) => !entry.isDirectory)
    .map((entry) => entry.name);
}
