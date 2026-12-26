import { SystemRandom, Topic } from "@joaofnds/flume";

import { TestTopic } from "./test-topic";

const random = new SystemRandom();

export function uniqueTestTopic(): TestTopic {
	const id = random.id();
	return { topic: new Topic(`orders.${id}`), token: `orders_${id}` };
}
