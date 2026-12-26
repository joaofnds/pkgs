import { beforeEach, describe, expect, it } from "bun:test";

import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { LASTING_MS, RedialDelay } from "./redial-delay";
import { LosingConnections } from "./test-support/losing-connections";

describe(RedialDelay, () => {
	const middleJitter = 0.5;
	let connections: LosingConnections;

	beforeEach(() => {
		const clock = new FakeClock();
		connections = new LosingConnections(
			new RedialDelay(clock, new FakeRandom(middleJitter)),
			clock,
		);
	});

	it("is nothing after the first connection lost", () => {
		expect(connections.delayAfterOneOf(0)).toBe(0);
	});

	it("grows with each connection in a row that did not last", () => {
		const delays = [1, 2, 3, 4].map(() =>
			connections.delayAfterOneOf(LASTING_MS - 1),
		);

		expect(delays).toEqual([0, 125, 250, 500]);
	});

	it("is nothing again after a connection that lasted", () => {
		connections.delayAfterOneOf(0);
		connections.delayAfterOneOf(0);

		expect([
			connections.delayAfterOneOf(LASTING_MS),
			connections.delayAfterOneOf(0),
		]).toEqual([0, 125]);
	});
});
