import { Retention, SystemClock, Topic } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { RetryPolicy } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";

import { topicStreamKey } from "../../src/redis-keys";
import { ServerFaults } from "../server-faults";
import { BillingInstances } from "./billing-instances";
import { chargeOf } from "./charge-of";
import { DecliningHandler } from "./declining-handler";
import { InspectedServer } from "./inspected-server";
import { uniqueTopic } from "./unique-topic";

const DAY_MS = 24 * 60 * 60 * 1000;

export class HeldFirstOrder {
	readonly topic: Topic;
	readonly pendingId: string;
	readonly probe: FakeProbe;
	private readonly handler: DecliningHandler;
	private readonly systemClock = new SystemClock();

	private constructor(props: {
		readonly topic: Topic;
		readonly pendingId: string;
		readonly probe: FakeProbe;
		readonly handler: DecliningHandler;
	}) {
		this.topic = props.topic;
		this.pendingId = props.pendingId;
		this.probe = props.probe;
		this.handler = props.handler;
	}

	static async start(
		server: InspectedServer,
		instances: BillingInstances,
	): Promise<HeldFirstOrder> {
		const topic = uniqueTopic();
		const charge = server.groupOf(chargeOf(topic));
		const probe = new FakeProbe();
		const handler = new DecliningHandler(1);
		const worker = instances.open({}, { probe });

		worker.topic(topic.name, {
			retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
		});
		worker.on({ topic: topic.name, subscription: "charge" }, handler, {
			leaseMs: MIN_LEASE_MS,
			retry: new RetryPolicy({ maxAttempts: 1 }),
		});
		await worker.start();

		for (const order of [1, 2, 3]) await worker.emit(topic.name, order);

		await pollUntil(
			"every order but the first is acknowledged",
			async () => {
				const pending = await charge.pendingCount();
				const lag = await charge.lag();

				return pending === 1 && lag === 0;
			},
			5_000,
			new SystemClock(),
		);

		const [pendingId] = await server.streams.ids(topicStreamKey(topic));

		return new HeldFirstOrder({ topic, pendingId, probe, handler });
	}

	async declineUntilParkRefused(): Promise<void> {
		this.handler.decline();
		await pollUntil(
			"the park is refused",
			() => this.probe.parkFailedCalls.length > 0,
			5_000,
			this.systemClock,
		);
	}

	async parkOnceMemoryFalls(faults: ServerFaults): Promise<void> {
		const memory = await faults.overMaxmemory();

		try {
			await this.declineUntilParkRefused();
		} finally {
			await memory.end();
		}

		await pollUntil(
			"the order is parked",
			() => this.probe.parkedCalls.length > 0,
			MIN_LEASE_MS + 5_000,
			this.systemClock,
		);
	}
}
