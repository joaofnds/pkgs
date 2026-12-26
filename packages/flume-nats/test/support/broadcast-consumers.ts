import {
	DeliveryMode,
	Flume,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { RetryPolicy, Subscription } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { ConsumerInfo } from "@nats-io/jetstream";

import { instancePositionName, topicStreamName } from "../../src/nats-names";
import { NatsTopologyStore } from "../../src/nats-topology-store";
import { JetStreamInspector } from "./jetstream-inspector";
import { refreshCacheConsumerOf } from "./refresh-cache-consumer-of";

export class BroadcastConsumers {
	private readonly stream: string;
	private readonly subscription: Subscription;

	constructor(
		private readonly inspector: JetStreamInspector,
		topic: Topic,
	) {
		this.stream = topicStreamName(topic);
		this.subscription = new Subscription({
			topic,
			namespace: "billing",
			name: "refresh-cache",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Broadcast,
			leaseMs: MIN_LEASE_MS,
		});
	}

	async leaveBehind(instanceId: string): Promise<string> {
		await new NatsTopologyStore({
			session: () => this.inspector,
			replicas: 1,
			instance: {
				id: instanceId,
				clock: new SystemClock(),
				random: new SystemRandom(),
			},
		}).createPosition(this.subscription, "new");
		return instancePositionName({
			subscription: this.subscription,
			instanceId,
		});
	}

	async take(consumer: string): Promise<boolean> {
		const gone = await this.inspector.client.consumers.get(
			this.stream,
			consumer,
		);

		const message = await gone.next({ expires: 5_000 });

		return message !== null;
	}

	async names(): Promise<string[]> {
		const consumers = await this.inspector.consumers(this.stream);
		return consumers.map(({ name }) => name).sort();
	}

	infoOf(flume: Flume): Promise<ConsumerInfo> {
		return this.inspector.manager.consumers.info(
			this.stream,
			refreshCacheConsumerOf(flume),
		);
	}
}
