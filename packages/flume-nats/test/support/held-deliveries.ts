import { DeliveredMessage } from "@joaofnds/flume";

/** Keeps every delivery it is given unsettled, each holding its slot, until released. */
export class HeldDeliveries {
	readonly messages: DeliveredMessage[] = [];
	private readonly released = Promise.withResolvers<void>();

	readonly hold = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		await this.released.promise;
	};

	release(): void {
		this.released.resolve();
	}
}
