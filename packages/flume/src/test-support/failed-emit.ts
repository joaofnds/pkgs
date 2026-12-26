import { FailedEmit } from "../application/held-emit";
import { EventId } from "../domain/event-id";
import { Topic } from "../domain/topic";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { neverReturns } from "./never-returns";

export function failedEmit(overrides: Partial<FailedEmit> = {}): FailedEmit {
	const event = {
		topic: new Topic("orders"),
		eventId: new EventId({ producer: "billing", value: "e-1" }),
	};

	return {
		event,
		bytes: 1,
		failure: new PublishRefusedError("disconnected", event),
		resend: neverReturns,
		...overrides,
	};
}
