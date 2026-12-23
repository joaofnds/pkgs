import {
	ConsumerTerms,
	DeliveredMessage,
	DeliveryMode,
	Subscription,
} from "@joaofnds/flume";
import {
	createFlumeInstance,
	FakeClock,
	FakeRandom,
} from "@joaofnds/flume/testing";
import { nextTurn } from "@joaofnds/flume-test-support";
import { GuardedBrokerProbe } from "../guarded-broker-probe";
import { NatsConnectionState } from "../nats-connection-state";
import { NatsConsumer } from "../nats-consumer";
import { JetStreamDelivery } from "../nats-delivered-message";
import { Routes } from "../pull-source";
import { FakeStatusFeed } from "./fake-status-feed";
import { labelPrintSubscription } from "./label-print-subscription";
import { ReceivedDelivery } from "./received-delivery";
import { RecordingBrokerProbe } from "./recording-broker-probe";
import { redriveOf } from "./redrive-of";
import { ScriptedParkingPublisher } from "./scripted-parking-publisher";
import { ScriptedPulls } from "./scripted-pulls";
import { SpyJetStreamDelivery } from "./spy-jet-stream-delivery";
import { StubArrivingPull } from "./stub-arriving-pull";

export interface NatsConsumerSettings {
	readonly topic?: ScriptedPulls;
	readonly redrive?: ScriptedPulls;
	readonly statuses?: FakeStatusFeed;
	readonly sub?: Subscription;
	readonly terms?: ConsumerTerms;
	readonly deliver?: (msg: DeliveredMessage) => Promise<void>;
	readonly flush?: () => Promise<void>;
	readonly parking?: ScriptedParkingPublisher;
	readonly deletePosition?: () => Promise<void>;
}

export class NatsConsumerHarness {
	readonly clock = new FakeClock();
	readonly instance = createFlumeInstance({
		clock: this.clock,
		random: new FakeRandom(0.5),
	});
	private readonly opened: NatsConsumer[] = [];
	private flushed = 0;
	private deleted = 0;

	private readonly countFlush = async (): Promise<void> => {
		this.flushed += 1;
	};

	private readonly countDeletedPosition = async (): Promise<void> => {
		this.deleted += 1;
	};

	get flushes(): number {
		return this.flushed;
	}

	get deletedPositions(): number {
		return this.deleted;
	}

	open({
		topic = new ScriptedPulls(),
		redrive = redriveOf(),
		statuses = new FakeStatusFeed(),
		sub = labelPrintSubscription(),
		terms = { leaseMs: sub.leaseMs, removesAcknowledged: false },
		deliver = async () => {},
		flush = this.countFlush,
		parking = new ScriptedParkingPublisher(),
		deletePosition = this.countDeletedPosition,
	}: NatsConsumerSettings = {}): NatsConsumer {
		const consumer = new NatsConsumer({
			sub,
			terms,
			deliver,
			routes: routesOf(sub, { topic, redrive }),
			connection: new NatsConnectionState(
				statuses,
				new GuardedBrokerProbe(new RecordingBrokerProbe()),
			),
			instance: this.instance,
			flush,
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
		const topic = new ScriptedPulls([new StubArrivingPull(arrival.promise)]);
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

function routesOf(
	sub: Subscription,
	{
		topic,
		redrive,
	}: { readonly topic: ScriptedPulls; readonly redrive: ScriptedPulls },
): Routes {
	const topicRoute = { source: topic, stream: "flume__orders" };

	if (sub.delivery === DeliveryMode.Broadcast) return { topic: topicRoute };

	return {
		topic: topicRoute,
		redrive: { source: redrive, stream: "flume__orders__redrive" },
	};
}
