import { DeliveredMessage, Hold } from "@joaofnds/flume";
import { overridingSettlements } from "./overriding-settlements";

export class RecordedSettlements {
	private readonly answers: Hold[] = [];
	private acks = 0;
	private nacks = 0;

	get extensions(): readonly Hold[] {
		return this.answers;
	}

	get extensionsAnswered(): number {
		return this.answers.length;
	}

	extensionsAnsweredAfter(answered: number): readonly Hold[] {
		return this.answers.slice(answered);
	}

	get acknowledgements(): number {
		return this.acks;
	}

	get handBacks(): number {
		return this.nacks;
	}

	record(message: DeliveredMessage): DeliveredMessage {
		return overridingSettlements(message, {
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
		});
	}
}
