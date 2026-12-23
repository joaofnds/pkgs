import { Topic } from "../index";
import { FakeBroker } from "../testing/fake-broker";

export async function observedPositions(
	broker: FakeBroker,
	topic: Topic,
): Promise<unknown[]> {
	const { positions } = await broker.retention.observePositions(topic);
	return positions.map(({ subscription, instanceId, activity }) => [
		subscription.key(),
		instanceId,
		activity,
	]);
}
