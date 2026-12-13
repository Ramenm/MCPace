import assert from "node:assert/strict";
import test from "node:test";

test("nested Node tests are executed by the canonical runner", () => {
	assert.equal(pathMarker(), "tests/node/nested");
});

function pathMarker() {
	return "tests/node/nested";
}
