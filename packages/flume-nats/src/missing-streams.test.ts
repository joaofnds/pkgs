import { describe, expect, it } from "bun:test";

import { FakeClock } from "@joaofnds/flume/testing";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/transport-node";

import { MissingStreams } from "./missing-streams";
import { apiError } from "./test-support/api-error";
import { HeldLookups } from "./test-support/held-lookups";

const STREAM = "flume__orders";
const notFound = apiError(JetStreamApiCodes.StreamNotFound);

describe(MissingStreams, () => {
	it("has a stream the server reports not found", async () => {
		const missing = new MissingStreams(
			() => Promise.reject(notFound),
			new FakeClock(),
		);

		expect(await missing.has(STREAM)).toBe(true);
	});

	it.each([
		{ outcome: "is found", info: () => Promise.resolve({}) },
		{
			outcome: "cannot be looked up",
			info: () => Promise.reject(new TimeoutError()),
		},
		{
			outcome: "is refused with another JetStream code",
			info: () => Promise.reject(apiError(JetStreamApiCodes.ConsumerNotFound)),
		},
	])("has no stream that $outcome", async ({ info }) => {
		const missing = new MissingStreams(info, new FakeClock());

		expect(await missing.has(STREAM)).toBe(false);
	});

	it("answers every caller waiting on one stream from one lookup", async () => {
		const lookups = new HeldLookups();
		const missing = new MissingStreams(lookups.info, new FakeClock());
		const answers = Promise.all([missing.has(STREAM), missing.has(STREAM)]);

		lookups.fail(notFound);

		expect({ answers: await answers, asked: lookups.asked }).toEqual({
			answers: [true, true],
			asked: [STREAM],
		});
	});

	it("looks up each stream apart", async () => {
		const lookups = new HeldLookups();
		const missing = new MissingStreams(lookups.info, new FakeClock());
		const answers = Promise.all([missing.has(STREAM), missing.has("other")]);

		lookups.fail(notFound);
		await answers;

		expect(lookups.asked).toEqual([STREAM, "other"]);
	});

	it("looks a stream up again once the lookup before it was answered", async () => {
		const lookups = new HeldLookups();
		const missing = new MissingStreams(lookups.info, new FakeClock());
		const first = missing.has(STREAM);
		lookups.fail(notFound);
		await first;

		const second = missing.has(STREAM);
		lookups.fail(notFound);
		await second;

		expect(lookups.asked).toEqual([STREAM, STREAM]);
	});

	it("leaves no timer behind once it is answered", async () => {
		const clock = new FakeClock();
		const lookups = new HeldLookups();
		const answer = new MissingStreams(lookups.info, clock).has(STREAM);

		lookups.fail(notFound);
		await answer;

		expect(clock.pendingTimers).toBe(0);
	});

	describe("when a lookup goes unanswered", () => {
		it("has no such stream within a second", async () => {
			const clock = new FakeClock();
			const missing = new MissingStreams(new HeldLookups().info, clock);
			const answer = missing.has(STREAM);

			clock.advance(1_000);

			expect(await answer).toBe(false);
		});
	});
});
