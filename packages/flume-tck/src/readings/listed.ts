import { ParkedMessage } from "@joaofnds/flume";

export function listed(message: ParkedMessage): unknown {
	if (message.kind === "undecodable") return message.error;

	return [message.eventId?.value, message.cause, message.deliveryCount];
}
