import { SystemClock, Topic } from "@joaofnds/flume";
import { ParkingHandler, pollUntil } from "@joaofnds/flume-test-support";
import { FakeProbe } from "@joaofnds/flume/testing";

import { OpenedFlumes } from "./opened-flumes";

const systemClock = new SystemClock();

export async function parkedOrders(
	topic: Topic,
	orders: readonly string[],
): Promise<void> {
	await using flumes = new OpenedFlumes();
	const probe = new FakeProbe();
	const worker = flumes.open({ probe });

	worker.topic(topic.name);
	worker.on(
		{ topic: topic.name, subscription: "charge" },
		new ParkingHandler(),
	);
	await worker.start();

	for (const order of orders) await worker.emit(topic.name, order);

	await pollUntil(
		"every order is parked",
		() => probe.parkedCalls.length === orders.length,
		5_000,
		systemClock,
	);
}
