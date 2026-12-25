import {
	type ConsumerTerms,
	type DeliveredMessage,
	type RunningConsumer,
	Subscription,
} from "../adapter";
import { consume } from "../testing/consume";
import { FakeBroker } from "../testing/fake-broker";

export async function consumeDeclared(
	broker: FakeBroker,
	sub: Subscription,
	deliver: (msg: DeliveredMessage) => Promise<void>,
	terms?: ConsumerTerms,
): Promise<RunningConsumer> {
	broker.server.createTopic(sub.topic);
	await broker.topology.createPosition(sub, "new");

	return consume(broker, sub, deliver, terms);
}
