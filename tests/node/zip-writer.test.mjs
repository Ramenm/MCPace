import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
	analyzePortableZipPaths,
	createZipFromDirectory,
	crc32,
	listZipEntries,
	listZipEntryMetadata,
	parseZipEntryMetadata,
} from "../../scripts/lib/zip-writer.mjs";

function tempRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "mcpace-zip-writer-"));
}

function write(root, relativePath, contents, mode = 0o644) {
	const destination = path.join(root, ...relativePath.split("/"));
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	fs.writeFileSync(destination, contents, { mode });
	fs.chmodSync(destination, mode);
	return destination;
}

function eocdOffset(buffer) {
	for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
		if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
	}
	throw new Error("test ZIP has no EOCD");
}

function mutateZip(archive, mutate) {
	const buffer = fs.readFileSync(archive);
	mutate(buffer, eocdOffset(buffer));
	fs.writeFileSync(archive, buffer);
}


function centralEntryOffsets(buffer) {
	const eocd = eocdOffset(buffer);
	const count = buffer.readUInt16LE(eocd + 10);
	const offsets = [];
	let offset = buffer.readUInt32LE(eocd + 16);
	for (let index = 0; index < count; index += 1) {
		offsets.push(offset);
		offset +=
			46 +
			buffer.readUInt16LE(offset + 28) +
			buffer.readUInt16LE(offset + 30) +
			buffer.readUInt16LE(offset + 32);
	}
	return offsets;
}

function entryLayout(buffer, central) {
	const local = buffer.readUInt32LE(central + 42);
	const dataStart =
		local +
		30 +
		buffer.readUInt16LE(local + 26) +
		buffer.readUInt16LE(local + 28);
	return { central, local, dataStart };
}


function storedZipBuffer(
	name,
	data,
	{ externalAttributes = 0o100644 * 0x10000 } = {},
) {
	const nameBytes = Buffer.from(name, "utf8");
	const payload = Buffer.from(data);
	const crc = crc32(payload);
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0x0800, 6);
	local.writeUInt16LE(0, 8);
	local.writeUInt32LE(crc, 14);
	local.writeUInt32LE(payload.length, 18);
	local.writeUInt32LE(payload.length, 22);
	local.writeUInt16LE(nameBytes.length, 26);
	const centralOffset = local.length + nameBytes.length + payload.length;
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE((3 << 8) | 20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0x0800, 8);
	central.writeUInt16LE(0, 10);
	central.writeUInt32LE(crc, 16);
	central.writeUInt32LE(payload.length, 20);
	central.writeUInt32LE(payload.length, 24);
	central.writeUInt16LE(nameBytes.length, 28);
	central.writeUInt32LE(externalAttributes, 38);
	central.writeUInt32LE(0, 42);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(1, 8);
	eocd.writeUInt16LE(1, 10);
	eocd.writeUInt32LE(central.length + nameBytes.length, 12);
	eocd.writeUInt32LE(centralOffset, 16);
	return Buffer.concat([local, nameBytes, payload, central, nameBytes, eocd]);
}

test("ZIP verifier accepts safe explicit directory entries", () => {
	const buffer = storedZipBuffer("root/", Buffer.alloc(0), {
		externalAttributes: 0x10,
	});
	const entries = parseZipEntryMetadata(buffer);
	assert.equal(entries.length, 1);
	assert.equal(entries[0].name, "root/");
	assert.equal(entries[0].isDirectory, true);
	assert.equal(entries[0].compressedSize, 0);
	assert.equal(entries[0].uncompressedSize, 0);
	assert.equal(
		entries[0].payloadSha256,
		crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex"),
	);
	const tmp = tempRoot();
	try {
		const archive = path.join(tmp, "directory.zip");
		fs.writeFileSync(archive, buffer);
		assert.deepEqual(listZipEntries(archive), []);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("ZIP verifier rejects name and platform attribute type disagreement", async (t) => {
	await t.test("directory name with regular-file Unix mode", () => {
		const buffer = storedZipBuffer("root/", Buffer.alloc(0));
		assert.throws(() => parseZipEntryMetadata(buffer), /directory|type|attribute/i);
	});
	await t.test("Unix symbolic-link entry", () => {
		const buffer = storedZipBuffer("link", "target", {
			externalAttributes: 0o120777 * 0x10000,
		});
		assert.throws(() => parseZipEntryMetadata(buffer), /symbolic|special|type|attribute/i);
	});
	await t.test("file name with DOS directory attribute", () => {
		const buffer = storedZipBuffer("root", Buffer.alloc(0), {
			externalAttributes: 0x10,
		});
		assert.throws(() => parseZipEntryMetadata(buffer), /directory|type|attribute/i);
	});
});

test("ZIP verifier rejects directory entries carrying payload bytes", () => {
	const buffer = storedZipBuffer("root/", "payload", {
		externalAttributes: 0x10,
	});
	assert.throws(
		() => parseZipEntryMetadata(buffer),
		/directory entry.*(?:size|payload|empty)/i,
	);
});

function makeZip(files, rootName = "r") {
	const tmp = tempRoot();
	const source = path.join(tmp, "source");
	const archive = path.join(tmp, "archive.zip");
	fs.mkdirSync(source, { recursive: true });
	for (const file of files) {
		write(source, file.path, file.contents ?? file.path, file.mode ?? 0o644);
	}
	createZipFromDirectory(source, archive, { rootName, date: new Date(0) });
	return { tmp, source, archive };
}

test("ZIP modes preserve filesystem authority instead of inferring it from content", { skip: process.platform === "win32" }, () => {
	const { tmp, archive } = makeZip([
		{ path: "rust.rs", contents: "#![allow(dead_code)]\n", mode: 0o644 },
		{ path: "tool.js", contents: "#!/usr/bin/env node\n", mode: 0o755 },
	]);
	try {
		const metadata = new Map(
			listZipEntryMetadata(archive).map((entry) => [entry.name, entry]),
		);
		assert.equal(metadata.get("r/rust.rs").unixMode & 0o777, 0o644);
		assert.equal(metadata.get("r/tool.js").unixMode & 0o777, 0o755);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("ZIP mode overrides make archive permissions independent of checkout modes", () => {
	const tmp = tempRoot();
	const source = path.join(tmp, "source");
	const archive = path.join(tmp, "archive.zip");
	try {
		fs.mkdirSync(source, { recursive: true });
		write(source, "bin/tool", "#!/bin/sh\nexit 0\n", 0o644);
		write(source, "data/config.json", "{}\n", 0o755);
		createZipFromDirectory(source, archive, {
			rootName: "r",
			date: new Date(0),
			modeOverrides: new Map([
				["bin/tool", 0o755],
				["data/config.json", 0o644],
			]),
		});
		const metadata = new Map(
			listZipEntryMetadata(archive).map((entry) => [entry.name, entry]),
		);
		assert.equal(metadata.get("r/bin/tool").unixMode & 0o777, 0o755);
		assert.equal(metadata.get("r/data/config.json").unixMode & 0o777, 0o644);
		assert.equal(
			metadata.get("r/bin/tool").payloadSha256,
			crypto.createHash("sha256").update("#!/bin/sh\nexit 0\n").digest("hex"),
		);
		assert.equal(
			metadata.get("r/data/config.json").payloadSha256,
			crypto.createHash("sha256").update("{}\n").digest("hex"),
		);

		assert.throws(
			() =>
				createZipFromDirectory(source, path.join(tmp, "stale.zip"), {
					rootName: "r",
					date: new Date(0),
					modeOverrides: new Map([["missing.txt", 0o644]]),
				}),
			/stale|missing|mode override/i,
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("EOCD comment length must terminate exactly at EOF", () => {
	const tmp = tempRoot();
	try {
		const archive = path.join(tmp, "bad.zip");
		const buffer = Buffer.alloc(22);
		buffer.writeUInt32LE(0x06054b50, 0);
		buffer.writeUInt16LE(1, 20);
		fs.writeFileSync(archive, buffer);
		assert.throws(() => listZipEntryMetadata(archive), /comment|end of central/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("multi-disk and ZIP64 EOCD values fail closed", async (t) => {
	for (const [label, mutate] of [
		["multi-disk", (buffer) => buffer.writeUInt16LE(1, 4)],
		["ZIP64 count", (buffer) => {
			buffer.writeUInt16LE(0xffff, 8);
			buffer.writeUInt16LE(0xffff, 10);
		}],
	]) {
		await t.test(label, () => {
			const tmp = tempRoot();
			try {
				const archive = path.join(tmp, "bad.zip");
				const buffer = Buffer.alloc(22);
				buffer.writeUInt32LE(0x06054b50, 0);
				mutate(buffer);
				fs.writeFileSync(archive, buffer);
				assert.throws(
					() => listZipEntryMetadata(archive),
					label === "multi-disk" ? /single-disk/i : /ZIP64/i,
				);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	}
});

test("central directory size must match parsed entries", () => {
	const { tmp, archive } = makeZip([{ path: "a", contents: "a" }]);
	try {
		mutateZip(archive, (buffer, eocd) => {
			buffer.writeUInt32LE(buffer.readUInt32LE(eocd + 12) + 1, eocd + 12);
		});
		assert.throws(() => listZipEntryMetadata(archive), /central directory size|boundary/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("central entries reject unsafe names and invalid local offsets", async (t) => {
	await t.test("unsafe name", () => {
		const { tmp, archive } = makeZip([{ path: "a", contents: "a" }]);
		try {
			mutateZip(archive, (buffer, eocd) => {
				const central = buffer.readUInt32LE(eocd + 16);
				assert.equal(buffer.readUInt16LE(central + 28), 3);
				buffer.write("../", central + 46, 3, "utf8");
			});
			assert.throws(() => listZipEntryMetadata(archive), /ZIP entry path|safe|segment/i);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	await t.test("local offset", () => {
		const { tmp, archive } = makeZip([{ path: "a", contents: "a" }]);
		try {
			mutateZip(archive, (buffer, eocd) => {
				const central = buffer.readUInt32LE(eocd + 16);
				buffer.writeUInt32LE(buffer.length + 1, central + 42);
			});
			assert.throws(() => listZipEntryMetadata(archive), /local header offset|outside/i);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

test("central directory rejects duplicate entry names", () => {
	const { tmp, archive } = makeZip([
		{ path: "a", contents: "a" },
		{ path: "b", contents: "b" },
	]);
	try {
		mutateZip(archive, (buffer, eocd) => {
			const first = buffer.readUInt32LE(eocd + 16);
			const firstNameLength = buffer.readUInt16LE(first + 28);
			const firstExtraLength = buffer.readUInt16LE(first + 30);
			const firstCommentLength = buffer.readUInt16LE(first + 32);
			const second = first + 46 + firstNameLength + firstExtraLength + firstCommentLength;
			const firstName = buffer.subarray(first + 46, first + 46 + firstNameLength);
			assert.equal(buffer.readUInt16LE(second + 28), firstName.length);
			firstName.copy(buffer, second + 46);
		});
		assert.throws(() => listZipEntryMetadata(archive), /duplicate ZIP entry/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("central directory validates the referenced local header", () => {
	const { tmp, archive } = makeZip([{ path: "a", contents: "a" }]);
	try {
		mutateZip(archive, (buffer, eocd) => {
			const central = buffer.readUInt32LE(eocd + 16);
			const local = buffer.readUInt32LE(central + 42);
			buffer.writeUInt32LE(0, local);
		});
		assert.throws(() => listZipEntryMetadata(archive), /local file header/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("ZIP paths reject Windows-invalid portable characters", { skip: process.platform === "win32" }, () => {
	for (const invalid of ["a<b", "a>b", "a:b", 'a"b', "a|b", "a?b", "a*b"]) {
		const tmp = tempRoot();
		try {
			const source = path.join(tmp, "source");
			fs.mkdirSync(source);
			write(source, invalid, "x");
			assert.throws(
				() => createZipFromDirectory(source, path.join(tmp, "out.zip"), { rootName: "r" }),
				/portable|invalid character/i,
				invalid,
			);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}
});


test("portable ZIP path analysis reports issues and cross-platform collisions", () => {
	const analysis = analyzePortableZipPaths([
		"docs/CON.txt",
		"src/App.js",
		"src/app.js",
		"unicode/café.txt",
		"unicode/cafe\u0301.txt",
	]);
	assert.deepEqual(analysis.issues, [
		{
			path: "docs/CON.txt",
			reason: "segment uses a Windows reserved device name: CON.txt",
		},
	]);
	assert.deepEqual(analysis.collisions, [
		{ key: "src/app.js", paths: ["src/App.js", "src/app.js"] },
		{
			key: "unicode/café.txt",
			paths: ["unicode/cafe\u0301.txt", "unicode/café.txt"],
		},
	]);
});


test("ZIP verifier cross-checks local and central security-critical fields", async (t) => {
	for (const [label, localOffset, centralOffset, mutate] of [
		["flags", 6, 8, (value) => value ^ 0x0800],
		["method", 8, 10, () => 0],
		["CRC", 14, 16, (value) => (value + 1) >>> 0],
		["compressed size", 18, 20, (value) => value + 1],
		["uncompressed size", 22, 24, (value) => value + 1],
	]) {
		await t.test(label, () => {
			const { tmp, archive } = makeZip([{ path: "payload.txt", contents: "payload" }]);
			try {
				mutateZip(archive, (buffer) => {
					const central = centralEntryOffsets(buffer)[0];
					const { local } = entryLayout(buffer, central);
					if (localOffset === 6 || localOffset === 8) {
						buffer.writeUInt16LE(mutate(buffer.readUInt16LE(local + localOffset)), local + localOffset);
					} else {
						buffer.writeUInt32LE(mutate(buffer.readUInt32LE(local + localOffset)), local + localOffset);
					}
					assert.notEqual(
						localOffset <= 8 ? buffer.readUInt16LE(local + localOffset) : buffer.readUInt32LE(local + localOffset),
						centralOffset <= 10 ? buffer.readUInt16LE(central + centralOffset) : buffer.readUInt32LE(central + centralOffset),
					);
				});
				assert.throws(() => listZipEntryMetadata(archive), new RegExp(`${label}|local|central`, "i"));
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	}
});

test("ZIP verifier recomputes payload CRC and rejects compressed-byte corruption", async (t) => {
	await t.test("claimed CRC changed in both headers", () => {
		const { tmp, archive } = makeZip([{ path: "payload.txt", contents: "payload" }]);
		try {
			mutateZip(archive, (buffer) => {
				const central = centralEntryOffsets(buffer)[0];
				const { local } = entryLayout(buffer, central);
				const wrong = (buffer.readUInt32LE(central + 16) + 1) >>> 0;
				buffer.writeUInt32LE(wrong, central + 16);
				buffer.writeUInt32LE(wrong, local + 14);
			});
			assert.throws(() => listZipEntryMetadata(archive), /CRC|payload/i);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	await t.test("compressed payload byte changed", () => {
		const { tmp, archive } = makeZip([{ path: "payload.txt", contents: "payload-payload-payload" }]);
		try {
			mutateZip(archive, (buffer) => {
				const central = centralEntryOffsets(buffer)[0];
				const { dataStart } = entryLayout(buffer, central);
				buffer[dataStart] ^= 0xff;
			});
			assert.throws(() => listZipEntryMetadata(archive), /payload|inflate|decompress|CRC/i);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

test("ZIP verifier rejects unsupported flags and compression methods", async (t) => {
	for (const [label, flags, method, pattern] of [
		["encryption", 0x0801, 8, /encrypt/i],
		["data descriptor", 0x0808, 8, /descriptor/i],
		["unsupported method", 0x0800, 99, /compression method|unsupported/i],
	]) {
		await t.test(label, () => {
			const { tmp, archive } = makeZip([{ path: "payload.txt", contents: "payload" }]);
			try {
				mutateZip(archive, (buffer) => {
					const central = centralEntryOffsets(buffer)[0];
					const { local } = entryLayout(buffer, central);
					buffer.writeUInt16LE(flags, central + 8);
					buffer.writeUInt16LE(flags, local + 6);
					buffer.writeUInt16LE(method, central + 10);
					buffer.writeUInt16LE(method, local + 8);
				});
				assert.throws(() => listZipEntryMetadata(archive), pattern);
			} finally {
				fs.rmSync(tmp, { recursive: true, force: true });
			}
		});
	}
});

test("ZIP verifier requires the UTF-8 flag for non-ASCII entry names", () => {
	const { tmp, archive } = makeZip([{ path: "café.txt", contents: "payload" }]);
	try {
		mutateZip(archive, (buffer) => {
			const central = centralEntryOffsets(buffer)[0];
			const { local } = entryLayout(buffer, central);
			buffer.writeUInt16LE(0, central + 8);
			buffer.writeUInt16LE(0, local + 6);
		});
		assert.throws(() => listZipEntryMetadata(archive), /UTF-8|non-ASCII/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("ZIP verifier rejects overlapping local entry ranges", () => {
	const { tmp, archive } = makeZip([
		{ path: "a.txt", contents: "aaaaaaaaaaaaaaaa" },
		{ path: "b.txt", contents: "bbbbbbbbbbbbbbbb" },
	]);
	try {
		mutateZip(archive, (buffer) => {
			const [firstCentral, secondCentral] = centralEntryOffsets(buffer);
			const first = entryLayout(buffer, firstCentral);
			const second = entryLayout(buffer, secondCentral);
			const overlappingSize = second.local - first.dataStart + 1;
			buffer.writeUInt32LE(overlappingSize, first.central + 20);
			buffer.writeUInt32LE(overlappingSize, first.local + 18);
		});
		assert.throws(() => listZipEntryMetadata(archive), /overlap|range|boundary/i);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("ZIP payload verification enforces per-entry and aggregate uncompressed limits", () => {
	const { tmp, archive } = makeZip([
		{ path: "a.txt", contents: "12345" },
		{ path: "b.txt", contents: "67890" },
	]);
	try {
		const buffer = fs.readFileSync(archive);
		assert.throws(
			() => parseZipEntryMetadata(buffer, { maxEntryUncompressedBytes: 4 }),
			/per-entry|entry.*limit|uncompressed/i,
		);
		assert.throws(
			() => parseZipEntryMetadata(buffer, { maxTotalUncompressedBytes: 9 }),
			/aggregate|total.*limit|uncompressed/i,
		);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});


test("ZIP verifier validates stored payload bytes as well as deflated payloads", () => {
	const valid = storedZipBuffer("r/stored.txt", "stored-payload");
	assert.deepEqual(parseZipEntryMetadata(valid).map((entry) => entry.name), ["r/stored.txt"]);
	const corrupted = Buffer.from(valid);
	const nameLength = corrupted.readUInt16LE(26);
	const dataStart = 30 + nameLength;
	corrupted[dataStart] ^= 0xff;
	assert.throws(() => parseZipEntryMetadata(corrupted), /CRC|payload/i);
});
