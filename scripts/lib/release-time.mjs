const FIXED_TIMESTAMP_PATTERN = /^(\d{2})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/;

function invalidTimestamp(value) {
	const display =
		typeof value === "string"
			? `'${value}'`
			: `<${value === null ? "null" : typeof value}>`;
	return new Error(
		`invalid release timestamp ${display}, expected a real UTC date in ddmmyy-hhmmss format`,
	);
}

function pad(value) {
	return String(value).padStart(2, "0");
}

function strictDate(value) {
	let milliseconds;
	try {
		milliseconds = Date.prototype.getTime.call(value);
	} catch {
		throw new TypeError("release clock must be a valid Date");
	}
	if (!Number.isFinite(milliseconds)) {
		throw new TypeError("release clock must be a valid Date");
	}
	return new Date(Math.floor(milliseconds / 1_000) * 1_000);
}

function fixedReleaseTime(value) {
	if (typeof value !== "string") throw invalidTimestamp(value);
	const match = FIXED_TIMESTAMP_PATTERN.exec(value);
	if (!match) throw invalidTimestamp(value);
	const [, dayText, monthText, yearText, hourText, minuteText, secondText] = match;
	const day = Number(dayText);
	const month = Number(monthText);
	const year = 2000 + Number(yearText);
	const hour = Number(hourText);
	const minute = Number(minuteText);
	const second = Number(secondText);
	const milliseconds = Date.UTC(year, month - 1, day, hour, minute, second, 0);
	const date = new Date(milliseconds);
	if (
		date.getUTCFullYear() !== year ||
		date.getUTCMonth() !== month - 1 ||
		date.getUTCDate() !== day ||
		date.getUTCHours() !== hour ||
		date.getUTCMinutes() !== minute ||
		date.getUTCSeconds() !== second
	) {
		throw invalidTimestamp(value);
	}
	return Object.freeze({ stamp: value, generatedAt: date.toISOString() });
}

export function resolveReleaseTime(override, now = new Date()) {
	if (override !== null && override !== undefined) {
		return fixedReleaseTime(override);
	}
	const date = strictDate(now);
	return Object.freeze({
		stamp: `${pad(date.getUTCDate())}${pad(date.getUTCMonth() + 1)}${String(date.getUTCFullYear()).slice(-2)}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`,
		generatedAt: date.toISOString(),
	});
}
