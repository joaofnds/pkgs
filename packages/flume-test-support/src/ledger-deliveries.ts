import { DeliveredMessage } from "@joaofnds/flume";
import { overridingSettlements } from "./overriding-settlements";

interface Delivery {
	settled: boolean;
	interrupted: boolean;
}

export class LedgerDeliveries {
	private readonly all: Delivery[] = [];

	get count(): number {
		return this.all.length;
	}

	get interrupted(): boolean {
		return this.all.some(({ interrupted }) => interrupted);
	}

	get settled(): boolean {
		return this.all.some(({ settled, interrupted }) => settled && !interrupted);
	}

	get mayRepeat(): boolean {
		return this.all.every(({ interrupted }) => interrupted);
	}

	add(message: DeliveredMessage): DeliveredMessage {
		const delivery: Delivery = { settled: false, interrupted: false };

		this.all.push(delivery);

		return overridingSettlements(message, {
			ack: async () => {
				await message.ack();
				delivery.settled = true;
			},
			park: async (destination, frame, signal) => {
				const hold = await message.park(destination, frame, signal);
				if (hold === "held") delivery.settled = true;

				return hold;
			},
		});
	}

	interrupt(): void {
		for (const delivery of this.all) delivery.interrupted = true;
	}
}
