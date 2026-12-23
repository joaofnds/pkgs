import { JetStreamDelivery } from "../nats-delivered-message";
import { Pull } from "../pull-source";

export class StubJoinedPull implements Pull {
	constructor(private readonly pulls: readonly Pull[]) {}

	async *[Symbol.asyncIterator](): AsyncIterator<JetStreamDelivery> {
		for (const pull of this.pulls) yield* pull;
	}

	drain(): void {}

	stop(): void {}
}
