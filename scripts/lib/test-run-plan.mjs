const BOOLEAN_OPTIONS = new Map([
	["--quiet", "quiet"],
	["--no-chunk", "noChunk"],
	["--shuffle", "shuffle"],
	["--reverse", "reverse"],
	["--list", "list"],
]);

const VALUE_OPTIONS = new Map([
	["--chunk-size", "chunkSize"],
	["--repeat", "repeat"],
	["--seed", "seed"],
	["--from-index", "fromIndex"],
	["--to-index", "toIndex"],
]);

function parseInteger(name, raw, { positive = false, max = Number.MAX_SAFE_INTEGER } = {}) {
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value < 0 || value > max || (positive && value === 0)) {
		throw new Error(
			`${name} must be a ${positive ? "positive" : "non-negative"} integer`,
		);
	}
	return value;
}

export function parseTestRunOptions(argv = []) {
	if (!Array.isArray(argv)) throw new TypeError("test runner arguments must be an array");
	const options = {
		quiet: false,
		noChunk: false,
		chunkSize: 6,
		repeat: 1,
		shuffle: false,
		seed: 0,
		reverse: false,
		fromIndex: null,
		toIndex: null,
		list: false,
	};
	const seen = new Set();
	let explicitChunkSize = false;
	let explicitSeed = false;

	for (let index = 0; index < argv.length; index += 1) {
		const token = argv[index];
		if (BOOLEAN_OPTIONS.has(token)) {
			if (seen.has(token)) throw new Error(`duplicate option: ${token}`);
			seen.add(token);
			options[BOOLEAN_OPTIONS.get(token)] = true;
			continue;
		}
		if (VALUE_OPTIONS.has(token)) {
			if (seen.has(token)) throw new Error(`duplicate option: ${token}`);
			seen.add(token);
			const raw = argv[index + 1];
			if (raw === undefined || raw.startsWith("--")) {
				throw new Error(`${token} requires a value`);
			}
			index += 1;
			const field = VALUE_OPTIONS.get(token);
			if (field === "chunkSize" || field === "repeat") {
				options[field] = parseInteger(token, raw, { positive: true });
			} else if (field === "seed") {
				options[field] = parseInteger(token, raw, { max: 0xffffffff });
				explicitSeed = true;
			} else {
				options[field] = parseInteger(token, raw);
			}
			if (field === "chunkSize") explicitChunkSize = true;
			continue;
		}
		throw new Error(`unknown option: ${token}`);
	}

	const hasFrom = options.fromIndex !== null;
	const hasTo = options.toIndex !== null;
	if (hasFrom !== hasTo) {
		throw new Error("--from-index and --to-index must be provided together");
	}
	if (hasFrom && options.fromIndex >= options.toIndex) {
		throw new Error("test range must be non-empty and --from-index must be less than --to-index");
	}
	if (explicitSeed && !options.shuffle) {
		throw new Error("--seed requires --shuffle");
	}
	if (options.noChunk && explicitChunkSize) {
		throw new Error("--no-chunk and --chunk-size are incompatible");
	}
	return Object.freeze(options);
}

function mulberry32(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
	};
}

function shuffleFiles(files, seed) {
	const result = [...files];
	const random = mulberry32(seed);
	for (let index = result.length - 1; index > 0; index -= 1) {
		const swapIndex = Math.floor(random() * (index + 1));
		[result[index], result[swapIndex]] = [result[swapIndex], result[index]];
	}
	return result;
}

function chunkFiles(files, chunkSize) {
	const chunks = [];
	for (let start = 0; start < files.length; start += chunkSize) {
		chunks.push(Object.freeze(files.slice(start, start + chunkSize)));
	}
	return Object.freeze(chunks);
}

function validateTestFiles(testFiles) {
	if (!Array.isArray(testFiles)) throw new TypeError("test files must be an array");
	const seen = new Set();
	for (const file of testFiles) {
		if (typeof file !== "string" || file.length === 0) {
			throw new Error("test file paths must be non-empty strings");
		}
		if (seen.has(file)) throw new Error(`duplicate test file: ${file}`);
		seen.add(file);
	}
}

export function createTestRunPlan(testFiles, options = parseTestRunOptions([])) {
	validateTestFiles(testFiles);
	const start = options.fromIndex ?? 0;
	const end = options.toIndex ?? testFiles.length;
	if (start > testFiles.length || end > testFiles.length) {
		throw new Error(
			`test range ${start}:${end} is outside discovered file count ${testFiles.length}`,
		);
	}
	const selected = testFiles.slice(start, end);
	if (selected.length === 0) {
		if (!options.list) throw new Error("test run plan selected zero tests");
		return Object.freeze({
			seed: options.shuffle ? options.seed : null,
			selectedCount: 0,
			repeat: options.repeat,
			totalFileExecutions: 0,
			rounds: Object.freeze([]),
		});
	}

	const rounds = [];
	for (let roundIndex = 0; roundIndex < options.repeat; roundIndex += 1) {
		let ordered = [...selected];
		if (options.shuffle) {
			const roundSeed =
				(options.seed + Math.imul(roundIndex, 0x9e3779b9)) >>> 0;
			ordered = shuffleFiles(ordered, roundSeed);
		}
		if (options.reverse) ordered.reverse();
		const files = Object.freeze(ordered);
		const chunkSize = options.noChunk ? files.length : options.chunkSize;
		rounds.push(
			Object.freeze({
				index: roundIndex,
				files,
				chunks: chunkFiles(files, chunkSize),
			}),
		);
	}

	return Object.freeze({
		seed: options.shuffle ? options.seed : null,
		selectedCount: selected.length,
		repeat: options.repeat,
		totalFileExecutions: selected.length * options.repeat,
		rounds: Object.freeze(rounds),
	});
}
