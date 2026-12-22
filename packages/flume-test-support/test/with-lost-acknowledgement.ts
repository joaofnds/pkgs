import { DeliveredMessage } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";

/** `message`, whose acknowledgement never reaches the server and is kept in `lost` instead, as a claim's is on a primary whose replica never saw the claim. */
export function withLostAcknowledgement(
	message: DeliveredMessage,
	lost: DeliveredMessage[],
): DeliveredMessage {
	return overridingSettlements(message, {
		ack: async () => {
			lost.push(message);
		},
	});
}
