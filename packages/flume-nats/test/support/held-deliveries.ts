import { DeliveredMessage } from "@joaofnds/flume";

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
