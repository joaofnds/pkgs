import { describe, expect, it } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { TimeoutError } from "@nats-io/transport-node";

import { StreamPublisher } from "./stream-publisher";
import { apiError } from "./test-support/api-error";
import { HeldLookups } from "./test-support/held-lookups";
import { asJetStreamOff, noResponders } from "./test-support/no-responders";

describe(StreamPublisher, () => {
	it("passes on a publish that went unanswered without looking its stream up", async () => {
		const lookups = new HeldLookups();
		const unanswered = new TimeoutError();
		const streams = new StreamPublisher(
			() => ({
				client: { publish: () => Promise.reject(unanswered) },
				manager: { streams: lookups },
				state: { connected: true },
			}),
			{ clock: new FakeClock(), random: new FakeRandom() },
		);

		const failure = await rejectionOf(
			streams.publish({
				stream: "flume__orders",
				subject: "flume.t.orders",
				body: new Uint8Array(),
				signals: [],
				lost: (cause) => new Error("stream missing", { cause }),
			}),
		);

		expect({ failure, asked: lookups.asked }).toEqual({
			failure: unanswered,
			asked: [],
		});
	});

	describe("when no server answers for the stream", () => {
		const unanswered = noResponders("flume.t.orders");

		it.each([
			{
				stream: "a stream the servers know",
				info: async () => ({}),
				expected: unanswered,
			},
			{
				stream: "a stream the servers miss",
				info: () => Promise.reject(apiError(JetStreamApiCodes.StreamNotFound)),
				expected: expect.objectContaining({
					message: "stream missing",
					cause: unanswered,
				}),
			},
		])(
			"rejects with the unanswered publish, not that JetStream is off, for $stream",
			async ({ info, expected }) => {
				const streams = new StreamPublisher(
					() => ({
						client: {
							publish: () => Promise.reject(asJetStreamOff(unanswered)),
						},
						manager: { streams: { info } },
						state: { connected: true },
					}),
					{ clock: new FakeClock(), random: new FakeRandom() },
				);

				const failure = await rejectionOf(
					streams.publish({
						stream: "flume__orders",
						subject: "flume.t.orders",
						body: new Uint8Array(),
						signals: [],
						lost: (cause) => new Error("stream missing", { cause }),
					}),
				);

				expect(failure).toEqual(expected);
			},
		);
	});
});
