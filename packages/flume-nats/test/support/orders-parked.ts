import { Flume, Topic } from "@joaofnds/flume";
import { orderIn } from "@joaofnds/flume-test-support";

export async function ordersParked(
	observer: Flume,
	topic: Topic,
): Promise<unknown[]> {
	const parked = await observer.parked(
		{ topic: topic.name, subscription: "charge" },
		{ limit: 10 },
	);
	return parked
		.map((message) =>
			message.kind === "dead-letter" ? orderIn(message.body) : message,
		)
		.sort();
}
