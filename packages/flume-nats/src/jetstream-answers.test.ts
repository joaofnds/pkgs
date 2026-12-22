import { describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import {
	NoRespondersError,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";
import { rejectionOf } from "../test/rejection-of";
import {
	isLostWrite,
	LEADERLESS_DELAY_MS,
	UNANSWERED_FOR_MS,
	unlessMissing,
	untilAnswered,
} from "./jetstream-answers";
import { UnansweredRequests } from "./test-support/unanswered-requests";

const SYSTEM_TEMPORARILY_UNAVAILABLE = 10008;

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
		new SystemClock(),
	);
}

describe(untilAnswered, () => {
	it("sends a request the server left unanswered again at once", async () => {
		const clock = new FakeClock();
		const requests = new UnansweredRequests({
			clock,
			failure: new TimeoutError(),
			takesMs: 5_000,
			failures: 2,
		});

		const answer = await untilAnswered(requests.send, clock);

		expect({ answer, sentAt: requests.sentAt }).toEqual({
			answer: "answer",
			sentAt: [0, 5_000, 10_000],
		});
	});

	it.each([
		{
			refused: "by a server that knows no leader",
			failure: apiError(SYSTEM_TEMPORARILY_UNAVAILABLE),
		},
		{
			refused: "for want of a server that leads its stream",
			failure: new Error("jetstream is not enabled", {
				cause: new RequestError("request failed", {
					cause: new NoRespondersError("flume_topology.topic.orders"),
				}),
			}),
		},
	])(
		"waits before it sends a request refused $refused again",
		async ({ failure }) => {
			const clock = new FakeClock();
			const requests = new UnansweredRequests({ clock, failure, failures: 1 });

			const answer = untilAnswered(requests.send, clock);
			await sendingAgainOn(clock);
			clock.advance(LEADERLESS_DELAY_MS);

			expect({ answer: await answer, sentAt: requests.sentAt }).toEqual({
				answer: "answer",
				sentAt: [0, LEADERLESS_DELAY_MS],
			});
		},
	);

	it("rejects with the last failure once it has sent the request for as long as it may", async () => {
		const clock = new FakeClock();
		const failure = new TimeoutError();
		const requests = new UnansweredRequests({
			clock,
			failure,
			takesMs: UNANSWERED_FOR_MS / 2,
		});

		const rejection = await rejectionOf(untilAnswered(requests.send, clock));

		expect({ rejection, sentAt: requests.sentAt }).toEqual({
			rejection: failure,
			sentAt: [0, UNANSWERED_FOR_MS / 2],
		});
	});

	it("sends a request the server refused for any other cause once", async () => {
		const clock = new FakeClock();
		const failure = apiError(JetStreamApiCodes.StreamNotFound);
		const requests = new UnansweredRequests({ clock, failure });

		const rejection = await rejectionOf(untilAnswered(requests.send, clock));

		expect({ rejection, sentAt: requests.sentAt }).toEqual({
			rejection: failure,
			sentAt: [0],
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
		{ stream: "a single server", code: 10071, lost: true },
		{ stream: "a replicated stream", code: 10164, lost: true },
		{ stream: "a full stream", code: 10077, lost: false },
	])("is $lost for error $code, as $stream answers", ({ code, lost }) => {
		expect(isLostWrite(apiError(code))).toBe(lost);
	});
});
