import { describe, expect, it } from "bun:test";

import { EventId, PublishRefusedError, Topic } from "@joaofnds/flume";
import { nextTurn, rejectionOf } from "@joaofnds/flume-test-support";
import { TimeoutError } from "@nats-io/transport-node";

import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsConnectionState } from "./nats-connection-state";
import { NatsPublisher } from "./nats-publisher";
import { apiError } from "./test-support/api-error";
import { FakeStatusFeed } from "./test-support/fake-status-feed";
import { publisherRefusedWith } from "./test-support/publisher-refused-with";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const topic = new Topic("orders");
const eventId = new EventId({ producer: "billing", value: "e-1" });

describe(NatsPublisher, () => {
	it.each([
		["the stream's limits", 10077],
		["the account's limits", 10002],
		["the server's resources", 10023],
		["the server's storage", 10047],
	])(
		"refuses as full an emit the server turns away for %s",
		async (_, code) => {
			const cause = apiError(code);

			const refusal = await rejectionOf(
				publisherRefusedWith(cause).publish(topic, new Uint8Array(), eventId),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "full",
					topic: topic.name,
					eventId: eventId.value,
					cause,
				}),
			);
		},
	);

	it("passes on a failure that leaves the event's fate unknown", async () => {
		const cause = new TimeoutError();

		const failure = await rejectionOf(
			publisherRefusedWith(cause).publish(topic, new Uint8Array(), eventId),
		);

		expect(failure).toBe(cause);
	});

	describe("when it never learns whether the server stored the event", () => {
		it("rejects only once the driver has flushed the event's bytes", async () => {
			const flush = Promise.withResolvers<void>();
			const publisher = publisherRefusedWith(new TimeoutError(), {
				connection: { flush: () => flush.promise },
				state: { connected: true, onChange: () => () => {} },
			});
			let settled = false;
			const publishing = rejectionOf(
				publisher.publish(topic, new Uint8Array(), eventId),
			).finally(() => {
				settled = true;
			});

			await nextTurn();
			const settledEarly = settled;
			flush.resolve();
			await publishing;

			expect(settledEarly).toBe(false);
		});

		it("rejects once its connection closes, since the driver then leaves a flush waiting", async () => {
			const feed = new FakeStatusFeed();
			const cause = new TimeoutError();
			const publisher = publisherRefusedWith(cause, {
				connection: { flush: () => new Promise(() => {}) },
				state: new NatsConnectionState(
					feed,
					new GuardedBrokerProbe(new RecordingBrokerProbe()),
				),
			});
			const publishing = rejectionOf(
				publisher.publish(topic, new Uint8Array(), eventId),
			);
			await nextTurn();

			await feed.push("end");

			expect(await publishing).toBe(cause);
		});
	});
});
