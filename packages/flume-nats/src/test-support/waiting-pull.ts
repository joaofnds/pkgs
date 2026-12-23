import { JetStreamDelivery } from "../nats-delivered-message";
import { Pull } from "../pull-source";

export class WaitingPull implements Pull {
	private readonly stopped = Promise.withResolvers<void>();

	constructor(private readonly onStop: () => void = () => {}) {}

	[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		return {
			next: async () => {
				await this.stopped.promise;
				return { done: true, value: undefined };
			},
		};
	}

	stop(): void {
		this.onStop();
		this.stopped.resolve();
	}
}
