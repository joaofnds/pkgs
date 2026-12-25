import { DeliveredMessage } from "@joaofnds/flume/adapter";

export class SettlingDelivery {
	private readonly begun = Promise.withResolvers<void>();
	private readonly finished = Promise.withResolvers<void>();
	readonly started = this.begun.promise;
	readonly settled = this.finished.promise;

	constructor(
		private readonly settle: (msg: DeliveredMessage) => Promise<unknown>,
	) {}

	readonly deliver = async (msg: DeliveredMessage): Promise<void> => {
		const settling = this.settle(msg);

		this.begun.resolve();
		await settling;
		this.finished.resolve();
	};
}
