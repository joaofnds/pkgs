import { describe, expect, it } from "bun:test";
import { EventId, PublishRefusedError, Topic } from "@joaofnds/flume";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { TimeoutError } from "@nats-io/transport-node";
import { NatsPublisher } from "./nats-publisher";
import { apiError } from "./test-support/api-error";
import { publisherRefusedWith } from "./test-support/publisher-refused-with";

const topic = new Topic("orders");
const eventId = new EventId({ producer: "billing", value: "e-1" });

describe(NatsPublisher, () => {
	it("refuses as full an emit its stream's limits turn away", async () => {
		const cause = apiError(10077);

		const refusal = await rejectionOf(
			publisherRefusedWith(cause).publish(topic, new Uint8Array(), eventId),
		);

		expect(refusal).toEqual(
			expect.objectContaining({
				constructor: PublishRefusedError,
				reason: "full",
				eventId,
				cause,
			}),
		);
	});

	it("passes on a failure that leaves the event's fate unknown", async () => {
		const cause = new TimeoutError();

		const failure = await rejectionOf(
			publisherRefusedWith(cause).publish(topic, new Uint8Array(), eventId),
		);

		expect(failure).toBe(cause);
	});
});
