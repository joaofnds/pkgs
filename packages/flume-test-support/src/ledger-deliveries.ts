import { DeliveredMessage } from "@joaofnds/flume";
import { overridingSettlements } from "./overriding-settlements";

interface Delivery {
	settled: boolean;
	interrupted: boolean;
}

/** Every delivery of one event to one destination. A fault explains one repeat of the deliveries it interrupted. */
export class LedgerDeliveries {
	private readonly all: Delivery[] = [];

	get count(): number {
		return this.all.length;
	}

	get interrupted(): boolean {
		return this.all.some(({ interrupted }) => interrupted);
	}

	/** Whether the broker confirmed a settlement that no fault made it lose. */
	get settled(): boolean {
		return this.all.some(({ settled, interrupted }) => settled && !interrupted);
	}

	/** Whether a fault interrupted every delivery so far, so the event may be delivered again. */
	get mayRepeat(): boolean {
		return this.all.every(({ interrupted }) => interrupted);
	}

	/** Records a delivery, and returns `message` recording here that the broker took its settlement. */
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
