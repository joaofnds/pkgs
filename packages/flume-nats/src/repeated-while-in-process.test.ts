import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { elapsed, rejectionOf } from "@joaofnds/flume-test-support";
import { JetStreamApiError } from "@nats-io/jetstream";
import { PublishUndecidedError } from "./publish-undecided-error";
import {
	IN_PROCESS_RETRY_DELAY_MS,
	PUBLISH_REQUEST_TIMEOUT_MS,
	repeatedWhileInProcess,
} from "./repeated-while-in-process";
import { apiError } from "./test-support/api-error";
import { sendingAgainOn } from "./test-support/sending-again-on";
import { UnansweredRequests } from "./test-support/unanswered-requests";
import { undecided } from "./test-support/undecided";

const DUPLICATE_IN_PROCESS = 10158;
const systemClock = new SystemClock();

const inProcess = new JetStreamApiError({
	code: 503,
	err_code: DUPLICATE_IN_PROCESS,
	description: "duplicate message id is in process",
});

describe(repeatedWhileInProcess, () => {
	const random = new FakeRandom(0.5);
	const connection = { connected: true };
	const delayMs = IN_PROCESS_RETRY_DELAY_MS * 1.5;

	it("resolves with the answer of a publish the server takes, sent once with the whole time to spend", async () => {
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
			timeouts: [PUBLISH_REQUEST_TIMEOUT_MS],
		});
	});

	it("waits a random share longer than the shortest delay before it repeats a publish still in process", async () => {
		const clock = new FakeClock();
		const publishes = new UnansweredRequests({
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
		await sendingAgainOn(clock);
		clock.advance(delayMs - 1);
		await elapsed(0, systemClock);
		const sentEarly = publishes.sentAt.length - 1;
		clock.advance(1);

		expect({
			answer: await answer,
			sentEarly,
			sentAt: publishes.sentAt,
		}).toEqual({ answer: "answer", sentEarly: 0, sentAt: [0, delayMs] });
	});

	it("gives a repeat only the time the publish before it left", async () => {
		const clock = new FakeClock();
		const publishes = new UnansweredRequests({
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
		await sendingAgainOn(clock);
		clock.advance(delayMs);
		await answer;

		expect(timeouts).toEqual([
			PUBLISH_REQUEST_TIMEOUT_MS,
			PUBLISH_REQUEST_TIMEOUT_MS - 4_000 - delayMs,
		]);
	});

	it.each([0, 0.5])(
		"rejects as undecided when %p ms are left for a repeat, which the client would refuse to send",
		async (leftMs) => {
			const clock = new FakeClock();
			const publishes = new UnansweredRequests({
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
			await sendingAgainOn(clock);
			clock.advance(delayMs);

			expect({
				rejection: await rejection,
				sentAt: publishes.sentAt,
			}).toEqual({ rejection: undecided(inProcess), sentAt: [0] });
		},
	);

	it("rejects as undecided when a repeat fails, since the first copy may be stored by then", async () => {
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
		await sendingAgainOn(clock);
		clock.advance(delayMs);

		expect(await rejection).toEqual(undecided(full));
	});

	it("rejects as undecided without a repeat once the connection is down, so the repeat does not queue", async () => {
		const clock = new FakeClock();
		const dropping = { connected: true };
		const publishes = new UnansweredRequests({ clock, failure: inProcess });

		const rejection = rejectionOf(
			repeatedWhileInProcess(publishes.send, {
				clock,
				random,
				connection: dropping,
				signals: [],
			}),
		);
		await sendingAgainOn(clock);
		dropping.connected = false;
		clock.advance(delayMs);

		expect({
			rejection: await rejection,
			sentAt: publishes.sentAt,
		}).toEqual({ rejection: undecided(inProcess), sentAt: [0] });
	});

	it("rejects as undecided without a repeat once its caller stops waiting", async () => {
		const clock = new FakeClock();
		const caller = new AbortController();
		const publishes = new UnansweredRequests({ clock, failure: inProcess });

		const rejection = rejectionOf(
			repeatedWhileInProcess(publishes.send, {
				clock,
				random,
				connection,
				signals: [caller.signal],
			}),
		);
		await sendingAgainOn(clock);
		caller.abort();

		expect({
			rejection: await rejection,
			sentAt: publishes.sentAt,
		}).toEqual({ rejection: undecided(inProcess), sentAt: [0] });
	});

	it("rejects with any other failure without a repeat", async () => {
		const clock = new FakeClock();
		const failure = new Error("the connection closed");
		const publishes = new UnansweredRequests({ clock, failure });

		const rejection = await rejectionOf(
			repeatedWhileInProcess(publishes.send, {
				clock,
				random,
				connection,
				signals: [],
			}),
		);

		expect({ rejection, sentAt: publishes.sentAt }).toEqual({
			rejection: failure,
			sentAt: [0],
		});
	});
});
