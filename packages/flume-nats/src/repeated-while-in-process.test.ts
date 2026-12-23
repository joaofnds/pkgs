import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { JetStreamApiError } from "@nats-io/jetstream";
import { rejectionOf } from "../test/rejection-of";
import {
	IN_PROCESS_RETRY_DELAY_MS,
	PUBLISH_REQUEST_TIMEOUT_MS,
	repeatedWhileInProcess,
} from "./repeated-while-in-process";
import { elapsed } from "./test-support/elapsed";
import { UnansweredRequests } from "./test-support/unanswered-requests";

const DUPLICATE_IN_PROCESS = 10158;
const systemClock = new SystemClock();

const inProcess = new JetStreamApiError({
	code: 503,
	err_code: DUPLICATE_IN_PROCESS,
	description: "duplicate message id is in process",
});

function repeatingOn(clock: FakeClock): Promise<void> {
	return pollUntil(
		"the publish waits to be repeated",
		() => clock.pendingTimers === 1,
		1_000,
		systemClock,
	);
}

describe(repeatedWhileInProcess, () => {
	const random = new FakeRandom(0.5);
	const delayMs = IN_PROCESS_RETRY_DELAY_MS * 1.5;

	it("resolves with the answer of a publish the server takes, sent once with the whole time to spend", async () => {
		const timeouts: number[] = [];

		const answer = await repeatedWhileInProcess(
			async (timeoutMs) => {
				timeouts.push(timeoutMs);
				return "stored";
			},
			{ clock: new FakeClock(), random },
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

		const answer = repeatedWhileInProcess(publishes.send, { clock, random });
		await repeatingOn(clock);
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
			{ clock, random },
		);
		await repeatingOn(clock);
		clock.advance(delayMs);
		await answer;

		expect(timeouts).toEqual([
			PUBLISH_REQUEST_TIMEOUT_MS,
			PUBLISH_REQUEST_TIMEOUT_MS - 4_000 - delayMs,
		]);
	});

	it.each([0, 0.5])(
		"rejects with the server's answer when %p ms are left for a repeat, which the client would refuse to send",
		async (leftMs) => {
			const clock = new FakeClock();
			const publishes = new UnansweredRequests({
				clock,
				failure: inProcess,
				takesMs: PUBLISH_REQUEST_TIMEOUT_MS - delayMs - leftMs,
			});

			const rejection = rejectionOf(
				repeatedWhileInProcess(publishes.send, { clock, random }),
			);
			await repeatingOn(clock);
			clock.advance(delayMs);

			expect({
				rejection: await rejection,
				sentAt: publishes.sentAt,
			}).toEqual({ rejection: inProcess, sentAt: [0] });
		},
	);

	it("rejects with any other failure without a repeat", async () => {
		const clock = new FakeClock();
		const failure = new Error("the connection closed");
		const publishes = new UnansweredRequests({ clock, failure });

		const rejection = await rejectionOf(
			repeatedWhileInProcess(publishes.send, { clock, random }),
		);

		expect({ rejection, sentAt: publishes.sentAt }).toEqual({
			rejection: failure,
			sentAt: [0],
		});
	});
});
