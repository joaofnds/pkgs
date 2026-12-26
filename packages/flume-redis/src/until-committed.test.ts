import { beforeEach, describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";
import { FakeRandom } from "@joaofnds/flume/testing";
import { WatchError } from "redis";

import { ContendedCommits } from "./test-support/contended-commits";
import { LeapingClock } from "./test-support/leaping-clock";
import { TransactionContendedError } from "./transaction-contended-error";
import { untilCommitted } from "./until-committed";

describe(untilCommitted, () => {
	const random = new FakeRandom(0.5);
	let clock: LeapingClock;

	beforeEach(() => {
		clock = new LeapingClock();
	});

	it("resolves with what the first attempt committed", async () => {
		const commits = new ContendedCommits(clock, 0);

		const outcome = await untilCommitted(commits.commit, {
			clock,
			random,
			signals: [],
		});

		expect({ outcome, attempts: commits.attempts }).toEqual({
			outcome: "committed",
			attempts: 1,
		});
	});

	describe("when another write aborts the transaction", () => {
		it("attempts it again after a random share of a delay that doubles", async () => {
			const commits = new ContendedCommits(clock, 4);

			const outcome = await untilCommitted(commits.commit, {
				clock,
				random,
				signals: [],
			});

			expect({ outcome, waitsMs: commits.waitsMs }).toEqual({
				outcome: "committed",
				waitsMs: [5, 10, 20, 40],
			});
		});

		it("rejects as contended once the 11th attempt aborts too", async () => {
			const commits = new ContendedCommits(clock, Number.POSITIVE_INFINITY);

			const rejection = await rejectionOf(
				untilCommitted(commits.commit, { clock, random, signals: [] }),
			);

			expect({ rejection, attempts: commits.attempts }).toEqual({
				rejection: expect.objectContaining({
					constructor: TransactionContendedError,
					cause: expect.any(WatchError),
				}),
				attempts: 11,
			});
		});

		it("waits no longer than half a second between attempts", async () => {
			const commits = new ContendedCommits(clock, 10);

			await untilCommitted(commits.commit, {
				clock,
				random: new FakeRandom(0.999),
				signals: [],
			});

			expect(Math.max(...commits.waitsMs)).toBe(499);
		});
	});

	describe("when the transaction fails for another reason", () => {
		it("rejects with the failure without another attempt", async () => {
			const failure = new Error("the connection closed");
			let attempts = 0;

			const rejection = await rejectionOf(
				untilCommitted(
					async () => {
						attempts += 1;
						throw failure;
					},
					{ clock, random, signals: [] },
				),
			);

			expect({ rejection, attempts }).toEqual({
				rejection: failure,
				attempts: 1,
			});
		});
	});
});
