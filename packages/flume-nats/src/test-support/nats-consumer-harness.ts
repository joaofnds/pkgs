import { DeliveryMode } from "@joaofnds/flume";
import { nextTurn } from "@joaofnds/flume-test-support";
import {
	ConsumerTerms,
	DeliveredMessage,
	Subscription,
} from "@joaofnds/flume/adapter";
import {
	consumerTerms,
	createFlumeInstance,
} from "@joaofnds/flume/adapter/testing";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { GuardedBrokerProbe } from "../guarded-broker-probe";
import { NatsConnectionState } from "../nats-connection-state";
import { NatsConsumer } from "../nats-consumer";
import { JetStreamDelivery } from "../nats-delivered-message";
import { PulledStreams } from "../pull-source";
import { FakeStatusFeed } from "./fake-status-feed";
import { labelPrintSubscription } from "./label-print-subscription";
import { ReceivedDelivery } from "./received-delivery";
import { RecordingBrokerProbe } from "./recording-broker-probe";
import { redriveOf } from "./redrive-of";
import { SpyJetStreamDelivery } from "./spy-jet-stream-delivery";
import { SpyParkingPublisher } from "./spy-parking-publisher";
import { SpyPulls } from "./spy-pulls";
import { StubArrivingPull } from "./stub-arriving-pull";

export interface NatsConsumerSettings {
	readonly topic?: SpyPulls;
	readonly redrive?: SpyPulls;
	readonly statuses?: FakeStatusFeed;
	readonly sub?: Subscription;
	readonly terms?: ConsumerTerms;
	readonly deliver?: (msg: DeliveredMessage) => Promise<void>;
	readonly parking?: SpyParkingPublisher;
	readonly deletePosition?: () => Promise<void>;
}

export class NatsConsumerHarness {
	readonly clock = new FakeClock();
	readonly instance = createFlumeInstance({
		clock: this.clock,
		random: new FakeRandom(0.5),
	});
	private readonly opened: NatsConsumer[] = [];
	private deleted = 0;

	private readonly countDeletedPosition = async (): Promise<void> => {
		this.deleted += 1;
	};

	get deletedPositions(): number {
		return this.deleted;
	}

	open({
		topic = new SpyPulls(),
		redrive = redriveOf(),
		statuses = new FakeStatusFeed(),
		sub = labelPrintSubscription(),
		terms = consumerTerms(sub),
		deliver = async () => {},
		parking = new SpyParkingPublisher(),
		deletePosition = this.countDeletedPosition,
	}: NatsConsumerSettings = {}): NatsConsumer {
		const consumer = new NatsConsumer({
			sub,
			terms,
			deliver,
			streams: streamsOf(sub, { topic, redrive }),
			connection: new NatsConnectionState(
				statuses,
				new GuardedBrokerProbe(new RecordingBrokerProbe()),
			),
			instance: this.instance,
			parking,
			deletePosition,
		});

		this.opened.push(consumer);

		return consumer;
	}

	async deliveredLate({
		leaseMs,
		waitMs,
	}: {
		readonly leaseMs: number;
		readonly waitMs: number;
	}): Promise<DeliveredMessage> {
		const arrival = Promise.withResolvers<JetStreamDelivery>();
		const topic = new SpyPulls([new StubArrivingPull(arrival.promise)]);
		const delivery = new ReceivedDelivery();

		await this.open({
			topic,
			sub: labelPrintSubscription({ leaseMs }),
			deliver: delivery.receive,
		}).activate();
		await nextTurn();

		this.clock.advance(waitMs);
		arrival.resolve(new SpyJetStreamDelivery());

		return delivery.message;
	}

	async stop(): Promise<void> {
		await Promise.all(this.opened.splice(0).map((consumer) => consumer.stop()));
	}
}

function streamsOf(
	sub: Subscription,
	{ topic, redrive }: { readonly topic: SpyPulls; readonly redrive: SpyPulls },
): PulledStreams {
	const topicRoute = { source: topic, stream: "flume__orders" };

	if (sub.delivery === DeliveryMode.Broadcast) return { topic: topicRoute };

	return {
		topic: topicRoute,
		redrive: { source: redrive, stream: "flume__orders__redrive" },
	};
}
