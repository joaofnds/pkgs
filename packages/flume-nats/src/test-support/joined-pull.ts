import { Pull } from "../nats-consumer";
import { JetStreamDelivery } from "../nats-delivered-message";

export class JoinedPull implements Pull {
	constructor(private readonly pulls: readonly Pull[]) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		for (const pull of this.pulls) yield* pull;
	}

	stop(): void {}
}
