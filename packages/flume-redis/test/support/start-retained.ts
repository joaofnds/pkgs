import { Topic } from "@joaofnds/flume";
import { Broker } from "@joaofnds/flume/adapter";

import { declaration } from "./declaration";

export async function startRetained(
	broker: Broker,
	topic: Topic,
	{ starts = 1 }: { readonly starts?: number } = {},
): Promise<void> {
	const { topics, subscriptions } = declaration(topic);

	await broker.topology.createTopic(topics[0]);

	for (let start = 0; start < starts; start++) {
		await broker.topology.createPosition(subscriptions[0], "retained");
	}
}
