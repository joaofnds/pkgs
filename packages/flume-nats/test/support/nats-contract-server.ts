import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { BrokerServer } from "@joaofnds/flume-tck";
import { dropNatsDeliveries, FaultProxy } from "@joaofnds/flume-test-support";
import { BrokerSetting, Subscription } from "@joaofnds/flume/adapter";
import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";
import {
	DiscardPolicy,
	jetstream,
	JetStreamManager,
	jetstreamManager,
	RetentionPolicy,
	StreamInfo,
} from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";

import { natsBroker } from "../../src/index";
import { maybeMissing } from "../../src/jetstream-answers";
import {
	consumerName,
	parkingStreamName,
	parkingSubject,
	positionName,
	topicStreamName,
	topicSubject,
} from "../../src/nats-names";
import { pullExpiryMs } from "../../src/pull-expiry";
import { brokerUrl } from "../broker-url";
import { positionParts } from "./position-parts";

export class NatsContractServer implements BrokerServer {
	readonly clock = new SystemClock();
	readonly random = new SystemRandom();
	readonly broker: BrokerServer["broker"];
	readonly deduplicating: BrokerServer["deduplicating"];

	private constructor(
		private readonly connection: NatsConnection,
		private readonly manager: JetStreamManager,
		private readonly opened: AsyncDisposableStack,
	) {
		const server = { servers: [brokerUrl()], replicas: 1 };

		this.broker = natsBroker(server);
		this.deduplicating = natsBroker({ ...server, deduplication: true });
	}

	static async open(): Promise<NatsContractServer> {
		await using opening = new AsyncDisposableStack();
		const connection = await connect({ servers: brokerUrl() });

		opening.defer(() => connection.close());

		const manager = await jetstreamManager(connection);

		return new NatsContractServer(connection, manager, opening.move());
	}

	async refusingAcknowledgements() {
		return natsBroker({
			servers: [brokerUrl()],
			replicas: 1,
			authenticator: usernamePasswordAuthenticator("noack", "noack"),
		});
	}

	async losingADelivery(subscription: Subscription) {
		const proxy = this.opened.use(await FaultProxy.start(brokerUrl()));
		const deliveries = `$JS.ACK.${topicStreamName(subscription.topic)}.${consumerName(subscription)}.`;
		let lost = false;

		proxy.filterConnections(() =>
			dropNatsDeliveries(deliveries, () => {
				if (lost) return false;

				lost = true;

				return true;
			}),
		);

		return {
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			readAgainWithinMs: pullExpiryMs(MIN_LEASE_MS),
		};
	}

	async createDriftedTopic(topic: Topic): Promise<readonly BrokerSetting[]> {
		await this.manager.streams.add({
			name: topicStreamName(topic),
			subjects: [topicSubject(topic)],
			retention: RetentionPolicy.Limits,
			max_msgs: 10,
		});
		return [
			{ field: "retention", declared: "interest", actual: "limits" },
			{ field: "discard", declared: "new", actual: "old" },
			{ field: "max_msgs", declared: -1, actual: 10 },
		];
	}

	async deleteTopic(topic: Topic): Promise<void> {
		await this.manager.streams.delete(topicStreamName(topic));
	}

	async deletePosition(subscription: Subscription): Promise<void> {
		await this.manager.consumers.delete(
			topicStreamName(subscription.topic),
			consumerName(subscription),
		);
	}

	async deleteInstancePosition(
		subscription: Subscription,
		instanceId: string,
	): Promise<void> {
		await maybeMissing(() =>
			this.manager.consumers.delete(
				topicStreamName(subscription.topic),
				positionName(subscription, instanceId),
			),
		);
	}

	async instancePositionRemoved(
		subscription: Subscription,
		instanceId: string,
	): Promise<boolean> {
		const position = await maybeMissing(() =>
			this.manager.consumers.info(
				topicStreamName(subscription.topic),
				positionName(subscription, instanceId),
			),
		);
		return position === undefined;
	}

	async topicHeld(topic: Topic): Promise<boolean> {
		const stream = await this.maybeStream(topic);
		return stream !== undefined;
	}

	async topicLength(topic: Topic): Promise<number> {
		const stream = await this.maybeStream(topic);
		return stream?.state.messages ?? 0;
	}

	positionParts(subscription: Subscription): Promise<readonly string[]> {
		return positionParts(this.manager, subscription);
	}

	async pendingDeliveries(subscription: Subscription): Promise<number> {
		const info = await this.manager.consumers.info(
			topicStreamName(subscription.topic),
			consumerName(subscription),
		);
		return info.num_ack_pending;
	}

	async deleteParking(subscription: Subscription): Promise<void> {
		await this.manager.streams.delete(parkingStreamName(subscription.topic));
	}

	async refuseParkingWrites(subscription: Subscription) {
		const name = parkingStreamName(subscription.topic);
		const info = await this.manager.streams.info(name);
		const { max_bytes, discard } = info.config;

		await this.manager.streams.update(name, {
			max_bytes: 1,
			discard: DiscardPolicy.New,
		});

		return async () => {
			await this.manager.streams.update(name, { max_bytes, discard });
		};
	}

	async storeParkedRecord(
		subscription: Subscription,
		record: Uint8Array,
	): Promise<void> {
		await jetstream(this.connection).publish(
			parkingSubject(subscription),
			record,
		);
	}

	close(): Promise<void> {
		return this.opened.disposeAsync();
	}

	private maybeStream(topic: Topic): Promise<StreamInfo | undefined> {
		return maybeMissing(() =>
			this.manager.streams.info(topicStreamName(topic)),
		);
	}
}
