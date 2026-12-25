import { TopologyEntryAddress } from "../ports/topology-store";

export class EntryReadFailure {
	constructor(
		readonly error: unknown,
		private readonly entry: {
			readonly topic: string;
			readonly subscription?: string;
		},
	) {}

	covers(address: TopologyEntryAddress): boolean {
		if (address.kind === "topic") {
			return (
				this.entry.subscription === undefined &&
				address.topic.name === this.entry.topic
			);
		}

		return (
			address.subscription.topic.name === this.entry.topic &&
			address.subscription.name === this.entry.subscription
		);
	}
}
