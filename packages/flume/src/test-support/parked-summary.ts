import { type ParkedMessage } from "../index";

export function parkedSummary(listed: readonly ParkedMessage[]): unknown[] {
	return listed.map((message) =>
		message.kind === "dead-letter"
			? [
					message.eventId?.value,
					message.cause,
					message.deliveryCount,
					message.parkedAt,
				]
			: message,
	);
}
