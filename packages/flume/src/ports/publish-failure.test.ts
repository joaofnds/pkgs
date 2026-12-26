import { describe, expect, it } from "bun:test";

import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { isPublishFailure } from "./publish-failure";
import { PublishRefusedError } from "./publish-refused-error";
import { PublishRejectedError } from "./publish-rejected-error";
import { PublishUnknownError } from "./publish-unknown-error";

const event = {
	topic: new Topic("orders"),
	eventId: new EventId({ producer: "billing", value: "order-42" }),
};
const denied = new Error("NOPERM");

describe(isPublishFailure, () => {
	it.each([
		{
			failure: new PublishRefusedError("full", event),
			message:
				'event "order-42" for topic "orders" was refused (full): the topic holds as much as its retention allows',
		},
		{
			failure: new PublishRejectedError("not-declared", event),
			message:
				'event "order-42" for topic "orders" was rejected (not-declared): no service has declared that topic yet, so check its name',
		},
		{
			failure: new PublishRejectedError("permission", event, denied),
			message:
				'event "order-42" for topic "orders" was rejected (permission): the credentials do not allow it (Error: NOPERM)',
		},
		{
			failure: new PublishUnknownError("deadline", event),
			message:
				'event "order-42" for topic "orders" may be stored (deadline): nothing confirmed it in time',
		},
	])(
		"reads $failure.name, whose message says what became of which event",
		({ failure, message }) => {
			expect(isPublishFailure(failure)).toBe(true);
			expect(failure.message).toBe(message);
		},
	);

	it.each([
		new PublishRefusedError("full", event),
		new PublishRejectedError("retired", event),
		new PublishUnknownError("deadline", event),
	])("reads the event and its topic from $name as strings", (failure) => {
		expect(failure).toMatchObject({
			topic: "orders",
			eventId: "order-42",
			producer: "billing",
		});
	});
});
