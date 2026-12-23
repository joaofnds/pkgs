import { Pull } from "../nats-consumer";
import { JetStreamDelivery } from "../nats-delivered-message";

/** The messages of each of its pulls, one after the other. */
export class JoinedPull implements Pull {
	constructor(private readonly pulls: readonly Pull[]) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		for (const pull of this.pulls) yield* pull;
	}

	stop(): void {}
}
