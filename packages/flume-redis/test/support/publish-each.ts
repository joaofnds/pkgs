import { Broker, EventId, Topic } from "@joaofnds/flume";

/** Publishes one event per value, in order, each with the producer billing. */
export async function publishEach(
	broker: Pick<Broker, "publish">,
	topic: Topic,
	values: readonly string[],
	body: (index: number) => Uint8Array = () => new Uint8Array([1]),
): Promise<void> {
	for (const [index, value] of values.entries())
		await broker.publish(
			topic,
			body(index),
			new EventId({ producer: "billing", value }),
		);
}
