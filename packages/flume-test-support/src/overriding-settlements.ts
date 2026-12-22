import { Bytes, DeliveredMessage, Hold, ParkingAddress } from "@joaofnds/flume";

export interface SettlementOverrides {
	readonly ack?: () => Promise<void>;
	readonly nack?: (delayMs?: number) => Promise<Hold>;
	readonly extend?: () => Promise<Hold>;
	readonly park?: (destination: ParkingAddress, frame: Bytes) => Promise<Hold>;
}

/** `message`, with the settlements `overrides` names replaced. */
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
		storedAtMs: message.storedAtMs,
		instanceId: message.instanceId,
		park:
			overrides.park ??
			((destination, frame) => message.park(destination, frame)),
		nack: overrides.nack ?? ((delayMs) => message.nack(delayMs)),
		extend: overrides.extend ?? (() => message.extend()),
		ack: overrides.ack ?? (() => message.ack()),
	};
}
