import { FakeBroker } from "@joaofnds/flume/testing";

/** Lets the publish `broker` holds reach the server, and returns once each subscriber took the event. */
export async function landHeldPublish(broker: FakeBroker): Promise<void> {
	const [held] = broker.heldPublishes;
	held.confirm();
	await held.settled;
	await broker.idle();
}
