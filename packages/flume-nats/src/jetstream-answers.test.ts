import { describe, expect, it } from "bun:test";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import {
	NoRespondersError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";
import {
	FIRST_RESEND_DELAY_MS,
	isLostWrite,
	meetsAnotherWrite,
	unlessMissing,
	untilAnswered,
} from "./jetstream-answers";
import { apiError } from "./test-support/api-error";
import { FailingRequests } from "./test-support/failing-requests";
import { sentAgainAfter } from "./test-support/sent-again-after";

const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

describe(untilAnswered, () => {
	const random = new FakeRandom(0.5);
	const unaborted = new AbortController().signal;
	const firstDelayMs = FIRST_RESEND_DELAY_MS * 1.5;

	it.each([
		{ failed: "that got no answer", failure: new TimeoutError() },
		{
			failed: "refused by a server that knows no leader",
			failure: apiError(SYSTEM_TEMPORARILY_UNAVAILABLE),
		},
		{
			failed: "refused while another write of its subject is undecided",
			failure: apiError(JetStreamApiCodes.StreamWrongLastSequenceUnknown),
		},
		{
			failed: "refused for want of a server that leads its stream",
			failure: new Error("jetstream is not enabled", {
				cause: new RequestError("request failed", {
					cause: new NoRespondersError("flume_topology.topic.orders"),
				}),
			}),
		},
	])(
		"waits a random share longer than the shortest delay before it sends a request $failed again",
		async ({ failure }) => {
			const clock = new FakeClock();
			const requests = new FailingRequests({ clock, failure, failures: 1 });

			const answer = untilAnswered(requests.send, {
				clock,
				random,
				signal: unaborted,
			});
			await sentAgainAfter(firstDelayMs, clock);

			expect({
				answer: await answer,
				sentAfterMs: requests.sentAfterMs,
			}).toEqual({
				answer: "answer",
				sentAfterMs: [0, firstDelayMs],
			});
		},
	);

	it("waits twice as long after each failure in a row, up to the longest delay", async () => {
		const clock = new FakeClock();
		const requests = new FailingRequests({
			clock,
			failure: new TimeoutError(),
			failures: 7,
		});

		const answer = untilAnswered(requests.send, {
			clock,
			random,
			signal: unaborted,
		});
		await Array.fromAsync([15, 30, 60, 120, 240, 375, 375], (delayMs) =>
			sentAgainAfter(delayMs, clock),
		);
		await answer;

		expect(requests.sentAfterMs).toEqual([
			0, 15, 45, 105, 225, 465, 840, 1_215,
		]);
	});

	it("sends a request the server refused for any other cause once", async () => {
		const clock = new FakeClock();
		const failure = apiError(JetStreamApiCodes.StreamNotFound);
		const requests = new FailingRequests({ clock, failure });

		const rejection = await rejectionOf(
			untilAnswered(requests.send, { clock, random, signal: unaborted }),
		);

		expect({ rejection, sentAfterMs: requests.sentAfterMs }).toEqual({
			rejection: failure,
			sentAfterMs: [0],
		});
	});

	it("sends nothing for a signal that has already aborted", async () => {
		const clock = new FakeClock();
		const requests = new FailingRequests({
			clock,
			failure: new TimeoutError(),
		});
		const reason = new Error("the caller gave up");

		const rejection = await rejectionOf(
			untilAnswered(requests.send, {
				clock,
				random,
				signal: AbortSignal.abort(reason),
			}),
		);

		expect({ rejection, sentAfterMs: requests.sentAfterMs }).toEqual({
			rejection: reason,
			sentAfterMs: [],
		});
	});

	describe("when no answer comes for thirty seconds", () => {
		it("rejects with the last failure", async () => {
			const clock = new FakeClock();
			const failure = new TimeoutError();
			const requests = new FailingRequests({
				clock,
				failure,
				takesMs: 15_000,
			});

			const rejection = rejectionOf(
				untilAnswered(requests.send, { clock, random, signal: unaborted }),
			);
			await nextTurn();
			clock.advance(firstDelayMs);

			expect({
				rejection: await rejection,
				sentAfterMs: requests.sentAfterMs,
			}).toEqual({
				rejection: failure,
				sentAfterMs: [0, 15_000 + firstDelayMs],
			});
		});
	});

	describe("when the signal aborts", () => {
		it("rejects with its reason, sending the request no more", async () => {
			const clock = new FakeClock();
			const requests = new FailingRequests({
				clock,
				failure: new TimeoutError(),
			});
			const caller = new AbortController();
			const reason = new Error("the caller gave up");
			const rejection = rejectionOf(
				untilAnswered(requests.send, { clock, random, signal: caller.signal }),
			);
			await nextTurn();

			caller.abort(reason);

			expect({
				rejection: await rejection,
				sentAfterMs: requests.sentAfterMs,
				pendingTimers: clock.pendingTimers,
			}).toEqual({ rejection: reason, sentAfterMs: [0], pendingTimers: 0 });
		});
	});

	describe("when the signal aborts while the server still owes an answer", () => {
		it("rejects with its reason", async () => {
			const caller = new AbortController();
			const reason = new Error("the caller gave up");
			const rejection = rejectionOf(
				untilAnswered(() => new Promise(() => {}), {
					clock: new FakeClock(),
					random,
					signal: caller.signal,
				}),
			);

			caller.abort(reason);

			expect(await rejection).toBe(reason);
		});
	});
});

describe(unlessMissing, () => {
	it.each([
		{ missing: "stream", code: JetStreamApiCodes.StreamNotFound },
		{ missing: "consumer", code: JetStreamApiCodes.ConsumerNotFound },
	])("resolves none for a missing $missing", async ({ code }) => {
		expect(
			await unlessMissing(() => Promise.reject(apiError(code))),
		).toBeUndefined();
	});

	describe("when the server refuses the request for another reason", () => {
		it("rejects with the refusal", async () => {
			const refusal = apiError(JetStreamApiCodes.NoMessageFound);

			expect(
				await rejectionOf(unlessMissing(() => Promise.reject(refusal))),
			).toBe(refusal);
		});
	});
});

describe(isLostWrite, () => {
	it.each([
		{ answer: "for a sequence another write took", code: 10071, lost: true },
		{ answer: "while another write is undecided", code: 10164, lost: false },
		{ answer: "for a full stream", code: 10077, lost: false },
	])("is $lost for error $code, $answer", ({ code, lost }) => {
		expect(isLostWrite(apiError(code))).toBe(lost);
	});
});

describe(meetsAnotherWrite, () => {
	it.each([
		{ answer: "for a sequence another write took", code: 10071, meets: true },
		{ answer: "while another write is undecided", code: 10164, meets: true },
		{ answer: "for a full stream", code: 10077, meets: false },
	])("is $meets for error $code, $answer", ({ code, meets }) => {
		expect(meetsAnotherWrite(apiError(code))).toBe(meets);
	});
});
