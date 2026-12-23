import { JetStreamDelivery } from "../nats-delivered-message";
import { Pull } from "../pull-source";

export class StubEndedPull implements Pull {
	constructor(private readonly failure?: unknown) {}

	[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		return {
			next: async () => {
				if (this.failure !== undefined) throw this.failure;

				return { done: true, value: undefined };
			},
		};
	}

	drain(): void {}

	stop(): void {}
}
