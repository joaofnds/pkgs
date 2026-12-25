import { Topic } from "../index";
import { FakeBroker } from "../testing/fake-broker";

export async function observedPositions(
	broker: FakeBroker,
	topic: Topic,
): Promise<unknown[]> {
	const observed = await broker.retention.observePositions(topic);
	return observed.positions.map(({ subscription, instanceId, activity }) => [
		subscription.key(),
		instanceId,
		activity,
	]);
}
