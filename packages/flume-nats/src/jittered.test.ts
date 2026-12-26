import { describe, expect, it } from "bun:test";

import { FakeRandom } from "@joaofnds/flume/testing";

import { jittered } from "./jittered";

describe(jittered, () => {
	it.each([
		{ fraction: 0, delayMs: 250 },
		{ fraction: 0.5, delayMs: 375 },
		{ fraction: 0.75, delayMs: 437.5 },
	])(
		"waits $delayMs ms for a delay of 250 on a draw of $fraction",
		({ fraction, delayMs }) => {
			expect(jittered(250, new FakeRandom(fraction))).toBe(delayMs);
		},
	);
});
