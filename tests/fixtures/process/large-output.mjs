import process from "node:process";

function parseByteCount(value, label) {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw new TypeError(`${label} must be a non-negative safe integer`);
	}
	return parsed;
}

async function writeExactly(stream, byte, totalBytes) {
	const chunk = Buffer.alloc(Math.min(64 * 1024, Math.max(totalBytes, 1)), byte);
	let remaining = totalBytes;
	while (remaining > 0) {
		const slice = chunk.subarray(0, Math.min(chunk.length, remaining));
		if (!stream.write(slice)) {
			await new Promise((resolve, reject) => {
				stream.once("drain", resolve);
				stream.once("error", reject);
			});
		}
		remaining -= slice.length;
	}
}

const stdoutBytes = parseByteCount(process.argv[2] ?? "0", "stdoutBytes");
const stderrBytes = parseByteCount(process.argv[3] ?? "0", "stderrBytes");
await writeExactly(process.stdout, 0x6f, stdoutBytes);
await writeExactly(process.stderr, 0x65, stderrBytes);
