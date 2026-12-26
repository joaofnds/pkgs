import { DeliveredMessage } from "@joaofnds/flume/adapter";

import { altered } from "../src/altered";

export function withLostAcknowledgement(
	message: DeliveredMessage,
	lost: DeliveredMessage[],
): DeliveredMessage {
	return altered(message, {
		ack: async () => {
			lost.push(message);
		},
	});
}
