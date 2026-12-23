import { Pull } from "../nats-consumer";
import { JetStreamDelivery } from "../nats-delivered-message";

export class EndedPull implements Pull {
	constructor(private readonly failure?: unknown) {}

	[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		return {
			next: async () => {
				if (this.failure !== undefined) throw this.failure;

				return { done: true, value: undefined };
			},
		};
	}

	stop(): void {}
}
