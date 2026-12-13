import assert from "node:assert/strict";

export function countBy(records, select) {
	const counts = new Map();
	for (const record of records) {
		const key = select(record);
		assert.equal(
			typeof key,
			"string",
			"evidence grouping keys must be strings",
		);
		assert.notEqual(key.length, 0, "evidence grouping keys must not be empty");
		counts.set(key, (counts.get(key) || 0) + 1);
	}
	return Object.fromEntries(
		[...counts.entries()].sort(([left], [right]) =>
			left.localeCompare(right),
		),
	);
}

export function assertCountMap(actual, records, select, label) {
	assert.deepEqual(
		Object.fromEntries(Object.entries(actual || {}).sort()),
		countBy(records, select),
		`${label} must be derived from the records`,
	);
}

export function assertRecordCollection(
	report,
	{
		recordsKey = "records",
		countKey = "sampleCount",
		identityKey = "name",
		indexKey = "index",
	} = {},
) {
	const records = report[recordsKey];
	assert.ok(Array.isArray(records), `${recordsKey} must be an array`);
	assert.equal(
		report[countKey],
		records.length,
		`${countKey} must equal ${recordsKey}.length`,
	);

	const identities = records.map((record) => record?.[identityKey]);
	assert.ok(
		identities.every((identity) =>
			typeof identity === "string" ? identity.trim().length > 0 : false,
		),
		`${recordsKey} must contain non-empty ${identityKey} values`,
	);
	assert.equal(
		new Set(identities).size,
		identities.length,
		`${recordsKey} ${identityKey} values must be unique`,
	);

	const indices = records.map((record) => record?.[indexKey]);
	const populatedIndexCount = indices.filter(Number.isSafeInteger).length;
	assert.ok(
		populatedIndexCount === 0 || populatedIndexCount === records.length,
		`${recordsKey} ${indexKey} values must be present for every record or none`,
	);
	if (populatedIndexCount === records.length) {
		assert.deepEqual(
			[...indices].sort((left, right) => left - right),
			Array.from({ length: records.length }, (_, index) => index + 1),
			`${recordsKey} ${indexKey} values must cover 1..N exactly once`,
		);
	}
	return records;
}
