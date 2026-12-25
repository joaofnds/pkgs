import { Broker, EventId, Topic } from "@joaofnds/flume";

export async function publishedEach(
	broker: Broker,
	topic: Topic,
	values: readonly number[],
): Promise<void> {
	for (const value of values) {
		await broker.publish(
			topic,
			new Uint8Array([value]),
			new EventId({ producer: "billing", value: `e-${value}` }),
		);
	}
}
