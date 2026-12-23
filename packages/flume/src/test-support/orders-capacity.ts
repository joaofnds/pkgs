import { TopicCapacity } from "../application/topic-capacity";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";

export function ordersCapacity({
	maxEntries,
	broker,
	clock,
}: {
	readonly maxEntries: number;
	readonly broker: FakeBroker;
	readonly clock: FakeClock;
}): TopicCapacity {
	const capacity = new TopicCapacity(broker.topology, clock);

	capacity.govern(
		new Map([
			[
				"orders",
				{
					strategy: "window",
					maxAgeMs: 3_600_000,
					deduplicationWindowMs: 120_000,
					maxEntries,
				},
			],
		]),
	);

	return capacity;
}
