import { EventId, Topic } from "../index";
import { FakeBroker } from "../testing/fake-broker";

export async function publishOrders(
	broker: FakeBroker,
	...bodies: number[]
): Promise<void> {
	await Promise.all(
		bodies.map((body) =>
			broker.publish(
				new Topic("orders"),
				Uint8Array.of(body),
				new EventId({ producer: "billing", value: `order-${body}` }),
			),
		),
	);
}
