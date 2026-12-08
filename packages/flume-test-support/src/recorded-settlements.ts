import { DeliveredMessage, Hold } from "@joaofnds/flume";

/** What a holder's extensions of its deliveries found, how many of its acknowledgements the broker took, and how many times it handed a delivery back. */
export class RecordedSettlements {
	private readonly answers: Hold[] = [];
	private acks = 0;
	private nacks = 0;

	/** What each extension found, in the order the broker answered them. */
	get extensions(): readonly Hold[] {
		return this.answers;
	}

	/** How many extensions the broker has answered. */
	get extensionsAnswered(): number {
		return this.answers.length;
	}

	/** What each extension answered after the first `answered` found, in the order the broker answered them. */
	extensionsAnsweredAfter(answered: number): readonly Hold[] {
		return this.answers.slice(answered);
	}

	/** How many of the holder's acknowledgements resolved. */
	get acknowledgements(): number {
		return this.acks;
	}

	/** How many times the holder handed a delivery back, whatever the broker answered. */
	get handBacks(): number {
		return this.nacks;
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
			nack: (delayMs) => {
				this.nacks += 1;
				return message.nack(delayMs);
			},
			extend: async () => {
				const hold = await message.extend();
				this.answers.push(hold);
				return hold;
			},
			ack: async () => {
				await message.ack();
				this.acks += 1;
			},
		};
	}
}
