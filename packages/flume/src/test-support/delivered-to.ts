import { Subscription } from "../adapter";
import { ObservedDelivery } from "../application/delivery-probe";
import { observeSubscription } from "../application/observe-subscription";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { connectedBroker } from "./connected-broker";
import { consumeDeclared } from "./consume-declared";

export async function deliveredTo(
	sub: Subscription,
): Promise<ObservedDelivery> {
	const broker = await connectedBroker(new FakeServer(), {
		clock: new FakeClock(),
	});

	await consumeDeclared(broker, sub, async () => {});

	const msg = await broker.deliverFresh(sub, {
		id: "1",
		body: new Uint8Array(),
	});

	return { identity: observeSubscription(sub), msg };
}
