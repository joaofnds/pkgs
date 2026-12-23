import { ParkedMessage } from "@joaofnds/flume";

export function parkedAs(message: ParkedMessage): unknown {
	if (message.kind === "undecodable") return message.error;

	return [message.cause, message.deliveryCount];
}
