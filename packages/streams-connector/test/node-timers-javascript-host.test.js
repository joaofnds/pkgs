import { describe, expect, it } from "bun:test";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { NodeTimers } from "../src/node-timers";

describe(NodeTimers, () => {
	describe("under a JavaScript host", () => {
		it("refuses a pause that is not a number", async () => {
			const paused = new NodeTimers().pause("20", new AbortController().signal);

			expect(await rejectionOf(paused)).toBeInstanceOf(TypeError);
		});
	});
});
