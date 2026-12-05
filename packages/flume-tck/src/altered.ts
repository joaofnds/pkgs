import { DeliveredMessage } from "@joaofnds/flume";

export function altered(
	msg: DeliveredMessage,
	change: Partial<DeliveredMessage>,
): DeliveredMessage {
	return {
		topic: msg.topic,
		route: msg.route,
		id: msg.id,
		body: msg.body,
		deliveryCount: msg.deliveryCount,
		storedAtMs: msg.storedAtMs,
		instanceId: msg.instanceId,
		provenance: msg.provenance,
		invalidFrame: msg.invalidFrame,
		park: (destination, frame) => msg.park(destination, frame),
		ack: () => msg.ack(),
		nack: (delayMs) => msg.nack(delayMs),
		extend: () => msg.extend(),
		...change,
	};
}
