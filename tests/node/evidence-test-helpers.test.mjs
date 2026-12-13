import assert from "node:assert/strict";
import test from "node:test";
import {
	assertCountMap,
	assertRecordCollection,
	countBy,
} from "./evidence-test-helpers.mjs";

test("countBy derives deterministic sorted totals from records", () => {
	const records = [{ group: "z" }, { group: "a" }, { group: "z" }];
	assert.deepEqual(countBy(records, (record) => record.group), { a: 1, z: 2 });
});

test("countBy rejects missing and non-string grouping keys", () => {
	assert.throws(() => countBy([{}], (record) => record.group), /must be strings/);
	assert.throws(() => countBy([{ group: "" }], (record) => record.group), /must not be empty/);
});

test("assertCountMap accepts derived totals regardless of object key order", () => {
	assert.doesNotThrow(() =>
		assertCountMap(
			{ z: 2, a: 1 },
			[{ group: "z" }, { group: "a" }, { group: "z" }],
			(record) => record.group,
			"groups",
		),
	);
});

test("assertCountMap rejects stale aggregate totals", () => {
	assert.throws(
		() =>
			assertCountMap(
				{ a: 2 },
				[{ group: "a" }],
				(record) => record.group,
				"groups",
			),
		/must be derived from the records/,
	);
});

test("assertRecordCollection accepts dynamic size, unique names, and contiguous indices", () => {
	const records = [{ name: "one", index: 1 }, { name: "two", index: 2 }];
	assert.equal(assertRecordCollection({ sampleCount: records.length, records }), records);
});

test("assertRecordCollection rejects count drift and duplicate identities", () => {
	assert.throws(
		() => assertRecordCollection({ sampleCount: 2, records: [{ name: "one", index: 1 }] }),
		/must equal records\.length/,
	);
	assert.throws(
		() =>
			assertRecordCollection({
				sampleCount: 2,
				records: [{ name: "same", index: 1 }, { name: "same", index: 2 }],
			}),
		/must be unique/,
	);
});

test("assertRecordCollection rejects index gaps", () => {
	assert.throws(
		() =>
			assertRecordCollection({
				sampleCount: 2,
				records: [{ name: "one", index: 1 }, { name: "two", index: 3 }],
			}),
		/must cover 1\.\.N/,
	);
});

test("assertRecordCollection rejects partially populated index fields", () => {
	assert.throws(
		() =>
			assertRecordCollection({
				sampleCount: 2,
				records: [{ name: "one", index: 1 }, { name: "two" }],
			}),
		/index values must be present for every record or none/,
	);
});
