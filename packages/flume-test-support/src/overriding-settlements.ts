import { DeliveredMessage, Hold } from "@joaofnds/flume";

export interface SettlementOverrides {
	readonly ack?: () => Promise<void>;
	readonly nack?: (delayMs?: number) => Promise<Hold>;
	readonly extend?: () => Promise<Hold>;
	readonly park?: DeliveredMessage["park"];
}

export function overridingSettlements(
	message: DeliveredMessage,
	overrides: SettlementOverrides,
): DeliveredMessage {
	return {
		invalidFrame: message.invalidFrame,
		topic: message.topic,
		route: message.route,
		id: message.id,
		body: message.body,
		deliveryCount: message.deliveryCount,
		storedAtServerMs: message.storedAtServerMs,
		instanceId: message.instanceId,
		park: overrides.park ?? ((frame, signal) => message.park(frame, signal)),
		nack: overrides.nack ?? ((delayMs) => message.nack(delayMs)),
		extend: overrides.extend ?? (() => message.extend()),
		ack: overrides.ack ?? (() => message.ack()),
	};
}
