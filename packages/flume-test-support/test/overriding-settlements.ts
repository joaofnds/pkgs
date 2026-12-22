import { DeliveredMessage, Hold } from "@joaofnds/flume";

/** `message`, with the settlements `overrides` names replaced. */
export function overridingSettlements(
	message: DeliveredMessage,
	overrides: {
		readonly ack?: () => Promise<void>;
		readonly extend?: () => Promise<Hold>;
	},
): DeliveredMessage {
	return {
		invalidFrame: message.invalidFrame,
		topic: message.topic,
		route: message.route,
		id: message.id,
		body: message.body,
		deliveryCount: message.deliveryCount,
		storedAtMs: message.storedAtMs,
		instanceId: message.instanceId,
		park: (destination, frame) => message.park(destination, frame),
		nack: (delayMs) => message.nack(delayMs),
		extend: overrides.extend ?? (() => message.extend()),
		ack: overrides.ack ?? (() => message.ack()),
	};
}
