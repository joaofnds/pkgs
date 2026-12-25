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
});
