import { ParkedMessage } from "@joaofnds/flume";

/** A parked message as a case compares it: its event id, cause and delivery count, or its error. */
export function listed(message: ParkedMessage): unknown {
	if (message.kind === "undecodable") return message.error;

	return [message.eventId?.value, message.cause, message.deliveryCount];
}
