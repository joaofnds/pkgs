import { EventId } from "../domain/event-id";
import { ParkingAddress } from "../domain/parking-address";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	MemoryUse,
	PreparedConsumer,
} from "../ports/consumer";
import { FlumeInstance } from "../ports/flume-instance";
import { ParkingStore } from "../ports/parking-store";
import {
	PublishRefusedError,
	PublishRefusedReason,
} from "../ports/publish-refused-error";
import {
	PublishRejectedError,
	PublishRejectedReason,
} from "../ports/publish-rejected-error";
import { RetentionSweep } from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyStore } from "../ports/topology-store";
import { EntryReadFailure } from "./entry-read-failure";
import { FakeBrokerMisuseError } from "./fake-broker-misuse-error";
import { FakeConnection } from "./fake-connection";
import { FakeConsumer } from "./fake-consumer";
import { FakeConsumers } from "./fake-consumers";
import { FakeDeliveredMessage } from "./fake-delivered-message";
import { FakeDeliveries } from "./fake-deliveries";
import { FakeParkingStore } from "./fake-parking-store";
import { FakeRetentionSweep } from "./fake-retention-sweep";
import { FakeServerState } from "./fake-server-state";
import { FakeTopologyStore } from "./fake-topology-store";
import { HeldPublish } from "./held-publish";
import { HeldPublishes } from "./held-publishes";
import { pendingUntil } from "./pending-until";
import { PublishedMessage } from "./published-message";
import { SettlementFaults } from "./settlement-faults";
import { StopFaults } from "./stop-faults";
import { TopologyFaults } from "./topology-faults";

/** A message handed straight to a consumer, past its group. */
export interface FreshMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly topic?: Topic;
	readonly storedAtMs?: number;
}

export interface RepeatedMessage extends FreshMessage {
	readonly count: number;
}

interface PrepareFailure {
	readonly affected: (sub: Subscription) => boolean;
	readonly cause: unknown;
}

/** One instance's broker on a fake server, whose every failure and delay a test decides. */
export class FakeBroker implements Broker {
	readonly deliveries: FakeDeliveredMessage[] = [];
	readonly topology: TopologyStore;
	/** The memory use the fake reports as last read; unset, it reports none. */
	memory?: MemoryUse;
	private readonly connection: FakeConnection;
	private readonly topologyFaults: TopologyFaults;
	private readonly parkingStore: FakeParkingStore;
	private readonly retentionSweep: FakeRetentionSweep;
	private readonly settlements = new SettlementFaults();
	private readonly stops: StopFaults;
	private readonly consumers: FakeConsumers;
	private readonly line: FakeDeliveries;
	private readonly held = new HeldPublishes();
	private holdingPublishes = false;
	private deduplicating = false;
	private publishFailure?: (eventId: EventId) => Error;
	private prepareHold?: (sub: Subscription) => boolean;
	private prepareFailure?: PrepareFailure;

	constructor(
		readonly instance: FlumeInstance,
		readonly server: FakeServerState,
	) {
		const { id, clock } = instance;

		this.connection = new FakeConnection(id);
		this.topologyFaults = new TopologyFaults(id, this.connection);
		this.topology = new FakeTopologyStore(server, clock, this.topologyFaults);
		this.parkingStore = new FakeParkingStore(server, this.connection, clock);
		this.retentionSweep = new FakeRetentionSweep(
			server,
			this.connection,
			clock,
		);
		this.stops = new StopFaults(this.connection);
		this.consumers = new FakeConsumers(this.connection);
		this.line = new FakeDeliveries({
			instance,
			server,
			connection: this.connection,
			settlements: this.settlements,
			lost: (sub, cause) =>
				this.lose((lost) => lost.key() === sub.key(), cause),
		});
		server.observeLosses(({ affects, instanceId }) => {
			if (instanceId === undefined || instanceId === id) this.lose(affects);
		});
	}

	get connected(): boolean {
		return this.connection.connected;
	}

	get dialling(): boolean {
		return this.connection.dialling;
	}

	get parking(): ParkingStore {
		return this.parkingStore;
	}

	get retention(): RetentionSweep {
		return this.retentionSweep;
	}

	/** How many sweeps the broker has started. */
	get sweeps(): number {
		return this.retentionSweep.sweeps;
	}

	get heldPublishes(): readonly HeldPublish[] {
		return this.held.all;
	}

	get published(): readonly PublishedMessage[] {
		return this.server.published;
	}

	publishedTo(
		destination: Topic | ParkingAddress | string,
	): readonly PublishedMessage[] {
		return this.server.publishedTo(destination);
	}

	async connect(signal: AbortSignal): Promise<void> {
		await this.connection.dialled(signal);

		this.restoreConnection();
	}

	async close(signal: AbortSignal): Promise<void> {
		if (this.consumers.running)
			throw new FakeBrokerMisuseError(
				"closed-with-running-consumers",
				this.instance.id,
			);

		await this.connection.close(signal);
	}

	dropConnection(): void {
		this.connection.drop();
		this.consumers.disconnect();
	}

	restoreConnection(): void {
		this.connection.establish();
		this.consumers.reconnect();
	}

	holdConnects(): void {
		this.connection.holdDials();
	}

	holdCloses(): void {
		this.connection.holdCloses();
	}

	/** Resolves once a close is held open, waiting on its signal. */
	untilCloseHeld(): Promise<void> {
		return this.connection.untilCloseHeld();
	}

	failClosesWith(error: unknown): void {
		this.connection.failClosesWith(error);
	}

	/** Holds every topology call until the broker closes. */
	holdTopology(): void {
		this.topologyFaults.hold();
	}

	failDeclaresWith(error: unknown): void {
		this.topologyFaults.failCallsWith(error);
	}

	/** Fails each read of the topic's entry, or of the subscription's entry when one is named. */
	failEntryReadsWith(
		error: unknown,
		entry: { readonly topic: string; readonly subscription?: string },
	): void {
		this.topologyFaults.failEntryReads(new EntryReadFailure(error, entry));
	}

	/** Lets entry reads that `failEntryReadsWith` failed succeed again. */
	restoreEntryReads(): void {
		this.topologyFaults.restoreEntryReads();
	}

	/** Fails each read of a topic's length with `error`, until called with `undefined`. */
	failLengthReadsWith(error: unknown): void {
		this.topologyFaults.failLengthReadsWith(error);
	}

	/** Holds every parking listing and redrive until the broker closes. */
	holdParking(): void {
		this.parkingStore.hold();
	}

	/** Holds each sweep from now on until the returned function runs. */
	holdSweeps(): () => void {
		return this.retentionSweep.holdSweeps();
	}

	failSweepsWith(error: unknown): void {
		this.retentionSweep.failSweepsWith(error);
	}

	failAcksWith(error: unknown): void {
		this.settlements.failAcksWith(error);
	}

	failParksWith(error: unknown): void {
		this.settlements.failParksWith(error);
	}

	/** Each park from now on stores its dead letter and then fails with `error`, leaving the delivery pending. */
	failParkAcknowledgementsWith(error: unknown): void {
		this.settlements.failParkAcknowledgementsWith(error);
	}

	/** Each park from now on stores its dead letter and then acknowledges its delivery over and over, unconfirmed, until the park's signal aborts. */
	loseParkAcknowledgements(): void {
		this.settlements.loseParkAcknowledgements();
	}

	/** Holds each park from now on until the returned release is called, the way a slow parking write keeps its delivery waiting. */
	holdParks(): () => void {
		return this.settlements.holdParks();
	}

	refusePublishes(cause: PublishRefusedReason): void {
		this.publishFailure = (eventId) => new PublishRefusedError(cause, eventId);
	}

	rejectPublishes(cause: PublishRejectedReason): void {
		this.publishFailure = (eventId) => new PublishRejectedError(cause, eventId);
	}

	holdPublishes(): void {
		this.holdingPublishes = true;
	}

	publishesHeld(count: number): Promise<void> {
		return this.held.reached(count);
	}

	/** Stores an event published again with one id inside its topic's deduplication window once, as an adapter with publish deduplication on does. */
	deduplicatePublishes(): void {
		this.deduplicating = true;
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		if (!this.connected) throw new PublishRefusedError("disconnected", eventId);

		if (this.publishFailure) throw this.publishFailure(eventId);

		if (this.server.isLost(topic))
			throw new PublishRejectedError("lost", eventId);

		if (this.holdingPublishes)
			await this.held.hold(new HeldPublish(topic, body));

		if (this.server.isFull(topic, body))
			throw new PublishRefusedError("full", eventId);

		const nowMs = this.server.nowMs(this.instance.clock);
		if (!this.deduplicating) {
			this.server.append(topic, body, nowMs);

			return;
		}

		if (this.server.storedWithinWindow(topic, eventId, nowMs)) return;

		this.server.append(topic, body, nowMs);
		this.server.markStored(topic, eventId, nowMs);
	}

	/** Holds each consumer preparation from now on that `affected` selects until its signal aborts or the broker closes. */
	holdPrepares(affected: (sub: Subscription) => boolean): void {
		this.prepareHold = affected;
	}

	/** Fails each consumer preparation from now on that `affected` selects with `cause`. */
	failPrepares(affected: (sub: Subscription) => boolean, cause: unknown): void {
		this.prepareFailure = { affected, cause };
	}

	/** Holds every consumer stop until the broker closes, as a stop waiting on a server that never answers does. */
	holdConsumerStops(): void {
		this.stops.hold();
	}

	failConsumerStopsWith(error: unknown): void {
		this.stops.failWith(error);
	}

	/** Each consumer stop from now on reports `cause` as a read whose end the broker refused. */
	refuseReadEndsWith(cause: unknown): void {
		this.stops.refuseReadEndsWith(cause);
	}

	async prepare(
		sub: Subscription,
		_terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		if (this.prepareHold?.(sub)) await this.closedOrAborted(signal);

		if (this.prepareFailure?.affected(sub)) throw this.prepareFailure.cause;

		return new FakeConsumer({
			sub,
			deliver,
			instance: this.instance,
			server: this.server,
			connection: this.connection,
			deliveries: this.line,
			stops: this.stops,
			joined: (consumer) => this.consumers.add(consumer),
			delivered: (msg) => this.deliveries.push(msg),
		});
	}

	/** Ends each consumer `affected` selects as lost, which one on a dropped connection learns only once it is restored. */
	lose(
		affected: (sub: Subscription) => boolean,
		cause: TopologyLostError = new TopologyLostError(),
	): void {
		this.consumers.lose(affected, cause);
	}

	/** Reports `cause` as a read that failed for each running consumer `affected` selects. */
	failReads(affected: (sub: Subscription) => boolean, cause: unknown): void {
		this.consumers.failReads(affected, cause);
	}

	isConsuming(sub: Subscription): boolean {
		return this.consumers.isReading(sub);
	}

	/** Counts the next delivery to this broker's consumers without handing it over, as a reply lost in transit would, so it returns only once its lease ends. */
	loseNextDelivery(): void {
		this.line.loseNext();
	}

	/** Resolves once no handler of this broker's consumers runs. */
	idle(): Promise<void> {
		return this.line.idle();
	}

	deliverFresh(
		sub: Subscription,
		message: FreshMessage,
	): Promise<FakeDeliveredMessage> {
		return this.deliver(sub, { ...message, count: 1 });
	}

	async redeliver(
		sub: Subscription,
		message: RepeatedMessage,
	): Promise<FakeDeliveredMessage> {
		if (message.count <= 1)
			throw new FakeBrokerMisuseError("fresh-redelivery-count", sub.key());

		return this.deliver(sub, message);
	}

	private async deliver(
		sub: Subscription,
		{ id, body, count, topic, storedAtMs }: RepeatedMessage,
	): Promise<FakeDeliveredMessage> {
		const member = this.consumers.receiving(sub);
		const delivered = this.line.message(
			sub,
			{
				entry: {
					id,
					body,
					storedAtMs: storedAtMs ?? this.server.nowMs(this.instance.clock),
					route: "topic",
				},
				deliveryCount: count,
			},
			{
				isCurrent: () => !member.stopped,
				settle: () => {},
				handBack: () => {},
				extend: () => {},
			},
			topic,
		);

		await member.deliver(delivered, () => {});

		return delivered;
	}

	private closedOrAborted(signal?: AbortSignal): Promise<never> {
		const { untilClosed } = this.connection;

		return pendingUntil(
			signal ? AbortSignal.any([untilClosed, signal]) : untilClosed,
		);
	}
}
