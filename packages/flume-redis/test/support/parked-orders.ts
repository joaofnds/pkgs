import { Flume, SystemClock, Topic } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { ENVELOPE_FIELD, redriveStreamKey } from "../../src/redis-keys";
import { BillingInstances } from "./billing-instances";
import { chargeOf } from "./charge-of";
import { orderIn } from "./order-in";
import { ParkingHandler } from "./parking-handler";
import { StreamInspector } from "./stream-inspector";

export class ParkedOrders {
	constructor(
		private readonly instances: BillingInstances,
		private readonly streams: StreamInspector,
	) {}

	async park(topic: Topic, orders: readonly string[]): Promise<void> {
		const probe = new FakeProbe();
		const worker = this.instances.open({}, { probe });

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
			new SystemClock(),
		);
		await worker.stop();
	}

	async parked(operator: Flume, topic: Topic): Promise<unknown[]> {
		const parked = await operator.parked(
			{ topic: topic.name, subscription: "charge" },
			{ limit: 10 },
		);
		return parked
			.map((message) =>
				message.kind === "dead-letter" ? orderIn(message.body) : message,
			)
			.sort();
	}

	async redriven(topic: Topic): Promise<unknown[]> {
		const entries = await this.streams.frames(
			redriveStreamKey(chargeOf(topic)),
		);
		return entries.map((entry) => orderIn(entry[ENVELOPE_FIELD])).sort();
	}
}
