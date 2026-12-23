import { FakeBroker } from "@joaofnds/flume/testing";

export async function landHeldPublish(broker: FakeBroker): Promise<void> {
	const [held] = broker.heldPublishes;

	held.confirm();
	await held.settled;
	await broker.idle();
}
