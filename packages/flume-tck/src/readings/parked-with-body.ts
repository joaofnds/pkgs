import { isDeepStrictEqual } from "node:util";

import { ParkedMessage } from "@joaofnds/flume";

export function parkedWithBody(
	message: ParkedMessage,
	body: Uint8Array,
): unknown {
	if (message.kind === "undecodable") return message.error;

	return [
		message.cause,
		message.deliveryCount,
		isDeepStrictEqual(Array.from(message.body), Array.from(body)),
	];
}
