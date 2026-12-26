import { describe, expect, it } from "bun:test";

import { MAX_PUBLISH_DEADLINE_MS } from "@joaofnds/flume";
import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { JetStreamApiError } from "@nats-io/jetstream";

import {
	IN_PROCESS_RETRY_DELAY_MS,
	PUBLISH_REQUEST_TIMEOUT_MS,
	repeatedWhileInProcess,
} from "./repeated-while-in-process";
import { apiError } from "./test-support/api-error";
import { FailingRequests } from "./test-support/failing-requests";
import { undecided } from "./test-support/undecided";

const DUPLICATE_IN_PROCESS = 10158;

const inProcess = new JetStreamApiError({
	code: 503,
	err_code: DUPLICATE_IN_PROCESS,
	description: "duplicate message id is in process",
});

describe(repeatedWhileInProcess, () => {
	const random = new FakeRandom(0.5);
	const connection = { connected: true };
	const delayMs = IN_PROCESS_RETRY_DELAY_MS * 1.5;

	it("resolves with the answer of a publish the server takes, sent once with the longest publish deadline to spend", async () => {
		const timeouts: number[] = [];

		const answer = await repeatedWhileInProcess(
			async (timeoutMs) => {
				timeouts.push(timeoutMs);
				return "stored";
			},
			{ clock: new FakeClock(), random, connection, signals: [] },
		);

		expect({ answer, timeouts }).toEqual({
			answer: "stored",
			timeouts: [MAX_PUBLISH_DEADLINE_MS],
		});
	});

	it("waits a random share longer than the shortest delay before it repeats a publish still in process", async () => {
		const clock = new FakeClock();
		const publishes = new FailingRequests({
			clock,
			failure: inProcess,
			failures: 1,
		});

		const answer = repeatedWhileInProcess(publishes.send, {
			clock,
			random,
			connection,
			signals: [],
		});
		await nextTurn();
		clock.advance(delayMs - 1);
		await nextTurn();
		const sentEarly = publishes.sentAfterMs.length - 1;
		clock.advance(1);

		expect({
			answer: await answer,
			sentEarly,
			sentAfterMs: publishes.sentAfterMs,
		}).toEqual({ answer: "answer", sentEarly: 0, sentAfterMs: [0, delayMs] });
	});

	it("gives a repeat only the time the publish before it left", async () => {
		const clock = new FakeClock();
		const publishes = new FailingRequests({
			clock,
			failure: inProcess,
			takesMs: 4_000,
			failures: 1,
		});
		const timeouts: number[] = [];

		const answer = repeatedWhileInProcess(
			(timeoutMs) => {
				timeouts.push(timeoutMs);
				return publishes.send();
			},
			{ clock, random, connection, signals: [] },
		);
		await nextTurn();
		clock.advance(delayMs);
		await answer;

		expect(timeouts).toEqual([
			PUBLISH_REQUEST_TIMEOUT_MS,
			PUBLISH_REQUEST_TIMEOUT_MS - 4_000 - delayMs,
		]);
	});

	describe("when a repeat fails", () => {
		it("rejects as undecided", async () => {
			const clock = new FakeClock();
			const full = apiError(10077);
			const failures = [inProcess, full];

			const rejection = rejectionOf(
				repeatedWhileInProcess(() => Promise.reject(failures.shift()), {
					clock,
					random,
					connection,
					signals: [],
				}),
			);
			await nextTurn();
			clock.advance(delayMs);

			expect(await rejection).toEqual(undecided(full));
		});
	});

	describe("when the client would refuse to send a repeat in the time left", () => {
		it.each([0, 0.5])(
			"rejects as undecided with %p ms left",
			async (leftMs) => {
				const clock = new FakeClock();
				const publishes = new FailingRequests({
					clock,
					failure: inProcess,
					takesMs: PUBLISH_REQUEST_TIMEOUT_MS - delayMs - leftMs,
				});

				const rejection = rejectionOf(
					repeatedWhileInProcess(publishes.send, {
						clock,
						random,
						connection,
						signals: [],
					}),
				);
				await nextTurn();
				clock.advance(delayMs);

				expect({
					rejection: await rejection,
					sentAfterMs: publishes.sentAfterMs,
				}).toEqual({ rejection: undecided(inProcess), sentAfterMs: [0] });
			},
		);
	});

	describe("when the connection is down", () => {
		it("rejects as undecided without a repeat, so none queues", async () => {
			const clock = new FakeClock();
			const dropping = { connected: true };
			const publishes = new FailingRequests({ clock, failure: inProcess });

			const rejection = rejectionOf(
				repeatedWhileInProcess(publishes.send, {
					clock,
					random,
					connection: dropping,
					signals: [],
				}),
			);
			await nextTurn();
			dropping.connected = false;
			clock.advance(delayMs);

			expect({
				rejection: await rejection,
				sentAfterMs: publishes.sentAfterMs,
			}).toEqual({ rejection: undecided(inProcess), sentAfterMs: [0] });
		});
	});

	describe("when its caller stops waiting", () => {
		it("rejects as undecided without a repeat", async () => {
			const clock = new FakeClock();
			const caller = new AbortController();
			const publishes = new FailingRequests({ clock, failure: inProcess });

			const rejection = rejectionOf(
				repeatedWhileInProcess(publishes.send, {
					clock,
					random,
					connection,
					signals: [caller.signal],
				}),
			);
			await nextTurn();
			caller.abort();

			expect({
				rejection: await rejection,
				sentAfterMs: publishes.sentAfterMs,
			}).toEqual({ rejection: undecided(inProcess), sentAfterMs: [0] });
		});
	});

	describe("when the publish fails for another reason", () => {
		it("rejects with the failure without a repeat", async () => {
			const clock = new FakeClock();
			const failure = new Error("the connection closed");
			const publishes = new FailingRequests({ clock, failure });

			const rejection = await rejectionOf(
				repeatedWhileInProcess(publishes.send, {
					clock,
					random,
					connection,
					signals: [],
				}),
			);

			expect({ rejection, sentAfterMs: publishes.sentAfterMs }).toEqual({
				rejection: failure,
				sentAfterMs: [0],
			});
		});
	});
});
