import { expect } from "bun:test";

import { EmittedEvent, PublishRefusedError } from "@joaofnds/flume";

export function refusedEmit(reason: string, event: EmittedEvent): unknown {
	return expect.objectContaining({
		constructor: PublishRefusedError,
		reason,
		topic: event.topic.name,
		eventId: event.eventId.value,
	});
}
