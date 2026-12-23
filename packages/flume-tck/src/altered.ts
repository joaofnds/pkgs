import { Bytes, DeliveredMessage } from "@joaofnds/flume";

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
		storedAtServerMs: msg.storedAtServerMs,
		instanceId: msg.instanceId,
		invalidFrame: msg.invalidFrame,
		park: (frame: Bytes, signal: AbortSignal) => msg.park(frame, signal),
		ack: () => msg.ack(),
		nack: (delayMs?: number) => msg.nack(delayMs),
		extend: () => msg.extend(),
		...change,
	} satisfies Record<keyof DeliveredMessage, unknown>;
}
