import { describe, expect, it } from "bun:test";
import { JetStreamApiCodes, JetStreamApiError } from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/transport-node";
import { rejectionOf } from "../test/rejection-of";
import {
	isLostWrite,
	MAX_UNANSWERED_REQUESTS,
	unlessMissing,
	untilAnswered,
} from "./jetstream-answers";
import { UnansweredRequests } from "./test-support/unanswered-requests";

function apiError(code: number): JetStreamApiError {
	return new JetStreamApiError({
		code: 400,
		err_code: code,
		description: "refused",
	});
}

describe(untilAnswered, () => {
	it("sends a request again until the server answers it", async () => {
		const requests = new UnansweredRequests(MAX_UNANSWERED_REQUESTS - 1);

		expect(await untilAnswered(requests.send)).toBe("answer");
	});

	it("gives up on a request left unanswered as many times as it may be sent", async () => {
		const requests = new UnansweredRequests(MAX_UNANSWERED_REQUESTS);

		const failure = await rejectionOf(untilAnswered(requests.send));

		expect({ failure, sent: requests.sent }).toEqual({
			failure: expect.any(TimeoutError),
			sent: MAX_UNANSWERED_REQUESTS,
		});
	});

	it("sends a request the server refused once", async () => {
		const refusal = apiError(JetStreamApiCodes.StreamNotFound);
		const requests = new UnansweredRequests(1, refusal);

		const failure = await rejectionOf(untilAnswered(requests.send));

		expect({ failure, sent: requests.sent }).toEqual({
			failure: refusal,
			sent: 1,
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
