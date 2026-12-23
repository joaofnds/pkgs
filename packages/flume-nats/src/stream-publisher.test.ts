import { describe, expect, it } from "bun:test";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { TimeoutError } from "@nats-io/transport-node";
import { StreamPublisher } from "./stream-publisher";
import { HeldLookups } from "./test-support/held-lookups";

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
				missing: (cause) => new Error("stream missing", { cause }),
			}),
		);

		expect({ failure, asked: lookups.asked }).toEqual({
			failure: unanswered,
			asked: [],
		});
	});
});
