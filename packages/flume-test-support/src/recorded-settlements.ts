import { DeliveredMessage, Hold } from "@joaofnds/flume";

/** What a holder's extensions of its deliveries found, and how often it acknowledged them. */
export class RecordedSettlements {
	private readonly holds: Hold[] = [];
	private acks = 0;

	get extensions(): readonly Hold[] {
		return this.holds;
	}

	get acknowledgements(): number {
		return this.acks;
	}

	/** `message`, recorded here as its holder settles it. */
	record(message: DeliveredMessage): DeliveredMessage {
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
			extend: async () => {
				const hold = await message.extend();
				this.holds.push(hold);
				return hold;
			},
			ack: () => {
				this.acks += 1;
				return message.ack();
			},
		};
	}
}
