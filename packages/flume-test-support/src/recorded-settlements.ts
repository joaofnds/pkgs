import { DeliveredMessage, Hold } from "@joaofnds/flume";

/** What a holder's extensions of its deliveries found, and how often it acknowledged them. */
export class RecordedSettlements {
	private readonly answers: { readonly asked: number; readonly hold: Hold }[] =
		[];
	private asks = 0;
	private acks = 0;

	/** What each extension found, in the order the broker answered them. */
	get extensions(): readonly Hold[] {
		return this.answers.map(({ hold }) => hold);
	}

	/** How many extensions the holder has asked for. */
	get extensionsAsked(): number {
		return this.asks;
	}

	/** What each extension asked for after the first `asked` found, in the order the broker answered them. */
	extensionsAskedAfter(asked: number): readonly Hold[] {
		return this.answers
			.filter((answer) => answer.asked >= asked)
			.map(({ hold }) => hold);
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
				const asked = this.asks;
				this.asks += 1;
				const hold = await message.extend();
				this.answers.push({ asked, hold });
				return hold;
			},
			ack: () => {
				this.acks += 1;
				return message.ack();
			},
		};
	}
}
