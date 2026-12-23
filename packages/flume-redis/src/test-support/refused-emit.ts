import { expect } from "bun:test";
import { EventId, PublishRefusedError } from "@joaofnds/flume";

export function refusedEmit(reason: string, eventId: EventId): unknown {
	return expect.objectContaining({
		constructor: PublishRefusedError,
		reason,
		eventId,
	});
}
