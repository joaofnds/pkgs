import { isDeepStrictEqual } from "node:util";
import { ParkedMessage } from "@joaofnds/flume";

export function parkedAsPublished(
	message: ParkedMessage,
	published: Uint8Array,
): unknown {
	if (message.kind === "undecodable") return message.error;

	return [
		message.cause,
		message.deliveryCount,
		isDeepStrictEqual(Array.from(message.body), Array.from(published)),
	];
}
