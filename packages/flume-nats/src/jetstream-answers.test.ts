import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	NoRespondersError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";
import { rejectionOf } from "../test/rejection-of";
import {
	FIRST_RESEND_DELAY_MS,
	isLostWrite,
	meetsAnotherWrite,
	UNANSWERED_FOR_MS,
	unlessMissing,
	untilAnswered,
} from "./jetstream-answers";
import { elapsed } from "./test-support/elapsed";
import { UnansweredRequests } from "./test-support/unanswered-requests";

const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;
const systemClock = new SystemClock();

function apiError(code: number): JetStreamApiError {
	return new JetStreamApiError({
		code: 400,
		err_code: code,
		description: "refused",
	});
}

/** Resolves once a request waits on the clock to be sent again. */
function sendingAgainOn(clock: FakeClock): Promise<void> {
	return pollUntil(
		"the request waits to be sent again",
		() => clock.pendingTimers === 1,
		1_000,
		systemClock,
	);
}

/** Lets a waiting request be sent again after `delayMs`, giving one that waits any less the time to be sent early. */
async function sentAgainAfter(
	delayMs: number,
	clock: FakeClock,
): Promise<void> {
	await sendingAgainOn(clock);
	clock.advance(delayMs - 1);
	await elapsed(0, systemClock);
	clock.advance(1);
	await elapsed(0, systemClock);
}

describe(untilAnswered, () => {
	const random = new FakeRandom(0.5);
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
			const requests = new UnansweredRequests({ clock, failure, failures: 1 });

			const answer = untilAnswered(requests.send, { clock, random });
			await sentAgainAfter(firstDelayMs, clock);

			expect({ answer: await answer, sentAt: requests.sentAt }).toEqual({
				answer: "answer",
				sentAt: [0, firstDelayMs],
			});
		},
	);

	it("waits twice as long after each failure in a row, up to the longest delay", async () => {
		const clock = new FakeClock();
		const requests = new UnansweredRequests({
			clock,
			failure: new TimeoutError(),
			failures: 7,
		});

		const answer = untilAnswered(requests.send, { clock, random });
		await Array.fromAsync([15, 30, 60, 120, 240, 375, 375], (delayMs) =>
			sentAgainAfter(delayMs, clock),
		);
		await answer;

		expect(requests.sentAt).toEqual([0, 15, 45, 105, 225, 465, 840, 1_215]);
	});

	it("rejects with the last failure once it has sent the request for as long as it may", async () => {
		const clock = new FakeClock();
		const failure = new TimeoutError();
		const requests = new UnansweredRequests({
			clock,
			failure,
			takesMs: UNANSWERED_FOR_MS / 2,
		});

		const rejection = rejectionOf(
			untilAnswered(requests.send, { clock, random }),
		);
		await sendingAgainOn(clock);
		clock.advance(firstDelayMs);

		expect({
			rejection: await rejection,
			sentAt: requests.sentAt,
		}).toEqual({
			rejection: failure,
			sentAt: [0, UNANSWERED_FOR_MS / 2 + firstDelayMs],
		});
	});

	it("sends a request the server refused for any other cause once", async () => {
		const clock = new FakeClock();
		const failure = apiError(JetStreamApiCodes.StreamNotFound);
		const requests = new UnansweredRequests({ clock, failure });

		const rejection = await rejectionOf(
			untilAnswered(requests.send, { clock, random }),
		);

		expect({ rejection, sentAt: requests.sentAt }).toEqual({
			rejection: failure,
			sentAt: [0],
		});
	});

	it("rejects with its signal's reason once the signal aborts, sending the request no more", async () => {
		const clock = new FakeClock();
		const requests = new UnansweredRequests({
			clock,
			failure: new TimeoutError(),
		});
		const caller = new AbortController();
		const reason = new Error("the caller gave up");
		const rejection = rejectionOf(
			untilAnswered(requests.send, { clock, random, signal: caller.signal }),
		);
		await sendingAgainOn(clock);

		caller.abort(reason);

		expect({
			rejection: await rejection,
			sentAt: requests.sentAt,
			pendingTimers: clock.pendingTimers,
		}).toEqual({ rejection: reason, sentAt: [0], pendingTimers: 0 });
	});

	it("rejects with its signal's reason once the signal aborts while the server still owes an answer", async () => {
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

	it("sends nothing for a signal that has already aborted", async () => {
		const clock = new FakeClock();
		const requests = new UnansweredRequests({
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

		expect({ rejection, sentAt: requests.sentAt }).toEqual({
			rejection: reason,
			sentAt: [],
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

	it("rejects with any other refusal", async () => {
		const refusal = apiError(JetStreamApiCodes.NoMessageFound);

		expect(
			await rejectionOf(unlessMissing(() => Promise.reject(refusal))),
		).toBe(refusal);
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
