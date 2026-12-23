import { AttemptReport } from "../application/guarded-probe";
import { Subscription } from "../index";
import { consume } from "../testing/consume";
import { FakeClock } from "../testing/fake-clock";
import { FakeServer } from "../testing/fake-server";
import { connectedBroker } from "./connected-broker";

export async function attemptOf(sub: Subscription): Promise<AttemptReport> {
	const broker = await connectedBroker(new FakeServer(), {
		clock: new FakeClock(),
	});

	await consume(broker, sub, async () => {});
	const msg = await broker.deliverFresh(sub, {
		id: "1",
		body: new Uint8Array(),
	});

	return { sub, msg, handlerInvoked: true };
}
