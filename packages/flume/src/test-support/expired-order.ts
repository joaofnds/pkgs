import { type DeliveredMessage } from "../adapter";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { holds } from "./holds";
import { ordersSubscription } from "./orders-subscription";
import { publishOrders } from "./publish-orders";
import { RecordingMember } from "./recording-member";

export async function expiredOrder(
	broker: FakeBroker,
	clock: FakeClock,
): Promise<DeliveredMessage> {
	const charge = await RecordingMember.join(
		broker,
		ordersSubscription("charge"),
		holds,
	);

	await publishOrders(broker, 1);
	await broker.idle();
	clock.advance(DEFAULT_LEASE_MS);
	await broker.idle();

	return charge.seen[0];
}
