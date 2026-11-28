import assert from "node:assert/strict";
import { test } from "node:test";
import { saturationRamp } from "./sat-ramp";

test("limits the number of independent topics on a 128-core machine", () => {
	assert.equal(saturationRamp(128, false, "independent").at(-1), 64);
	assert.equal(saturationRamp(128, false, "shared").at(-1), 128);
	assert.deepEqual(saturationRamp(1, true, "independent"), [1]);
});
