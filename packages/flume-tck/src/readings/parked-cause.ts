import { ParkedMessage } from "@joaofnds/flume";

export function parkedCause(message: ParkedMessage): unknown {
	if (message.kind === "undecodable") return message.error;

	return [message.eventId?.value, message.cause];
}
