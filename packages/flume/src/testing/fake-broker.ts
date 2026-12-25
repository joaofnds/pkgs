import { EventId } from "../domain/event-id";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TypedTopic } from "../domain/typed-topic";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	MemoryUse,
	PreparedConsumer,
} from "../ports/consumer";
import { EmittedEvent } from "../ports/emitted-event";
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
import { Injected } from "./injected";
import { PublishedMessage } from "./published-message";
import { SettlementFaults } from "./settlement-faults";
import { StopFaults } from "./stop-faults";
import { TopologyFaults } from "./topology-faults";

export interface FreshMessage {
	readonly id: string;
	readonly body: Bytes;
	readonly storedAtServerMs?: number;
	readonly invalidFrame?: DeliveredMessage["invalidFrame"];
}

export interface RepeatedMessage extends FreshMessage {
	readonly count: number;
}

interface PrepareHold {
	readonly affected: (sub: Subscription) => boolean;
	readonly released: Promise<void>;
}

interface PrepareFailure {
	readonly affected: (sub: Subscription) => boolean;
	readonly cause: unknown;
}

/**
 * What one instance sees of a `FakeServer`. A method that returns a function makes
 * calls fail or wait until the test calls that function.
 */
export class FakeBroker implements Broker {
	readonly topology: TopologyStore;
	private readonly clock: Clock;
	private readonly connection: FakeConnection;
	private readonly topologyFaults: TopologyFaults;
	private readonly parkingStore: FakeParkingStore;
	private readonly retentionSweep: FakeRetentionSweep;
	private readonly settlements = new SettlementFaults();
	private readonly stops: StopFaults;
	private readonly consumers: FakeConsumers;
	private readonly outgoing: FakeDeliveries;
	private readonly held = new HeldPublishes();
	private memoryUse?: MemoryUse;
	private readonly publishHold = new Injected<true>();
	private readonly publishFailure = new Injected<
		(event: EmittedEvent) => Error
	>();
	private readonly prepareHold = new Injected<PrepareHold>();
	private readonly prepareFailure = new Injected<PrepareFailure>();
	private deduplicating = false;

	constructor(
		readonly instance: FlumeInstance,
		readonly server: FakeServerState,
	) {
		const clock = server.adoptClock(instance.clock);

		this.clock = clock;
		this.connection = new FakeConnection(instance.id);
		this.topologyFaults = new TopologyFaults(this.connection);
		this.topology = new FakeTopologyStore(
			server,
			instance,
			this.topologyFaults,
		);
		this.parkingStore = new FakeParkingStore(server, this.connection, clock);
		this.retentionSweep = new FakeRetentionSweep(
			server,
			this.connection,
			clock,
		);
		this.stops = new StopFaults(this.connection);
		this.consumers = new FakeConsumers(this.connection);
		this.outgoing = new FakeDeliveries({
			instance,
			server,
			connection: this.connection,
			settlements: this.settlements,
			lost: (sub, cause) =>
				this.lose((lost) => lost.key() === sub.key(), cause),
		});

		server.observeLosses(({ affects, instanceId }) => {
			if (instanceId === undefined || instanceId === instance.id) {
				this.lose(affects);
			}
		});
	}

	get connected(): boolean {
		return this.connection.connected;
	}

	get dialFailure(): unknown {
		return this.connection.dialFailure;
	}

	get dialling(): boolean {
		return this.connection.dialling;
	}

	get closing(): boolean {
		return this.connection.closing;
	}

	get memory(): MemoryUse | undefined {
		return this.memoryUse;
	}

	get deliveries(): readonly FakeDeliveredMessage[] {
		return this.outgoing.all;
	}

	get parking(): ParkingStore {
		return this.parkingStore;
	}

	get retention(): RetentionSweep {
		return this.retentionSweep;
	}

	get heldPublishes(): readonly HeldPublish[] {
		return this.held.all;
	}

	get published(): readonly PublishedMessage[] {
		return this.server.published;
	}

	publishedTo(topic: string | Topic | TypedTopic): readonly PublishedMessage[] {
		return this.server.publishedTo(topic);
	}

	async connect(signal: AbortSignal): Promise<void> {
		await this.connection.dialled(signal);
	}

	async close(signal: AbortSignal): Promise<void> {
		if (this.consumers.running) {
			throw new FakeBrokerMisuseError(
				"closed-with-running-consumers",
				this.instance.id,
			);
		}

		await this.connection.close(signal);
	}

	dropConnection(): () => void {
		const restore = this.connection.drop();

		this.consumers.disconnect();

		return () => {
			restore();
			if (this.connected) this.consumers.reconnect();
		};
	}

	holdConnects(): () => void {
		return this.connection.holdDials();
	}

	failDialsWith(error: unknown): () => void {
		return this.connection.failDialsWith(error);
	}

	holdCloses(): () => void {
		return this.connection.holdCloses();
	}

	untilCloseHeld(): Promise<void> {
		return this.connection.untilCloseHeld();
	}

	failClosesWith(error: unknown): () => void {
		return this.connection.failClosesWith(error);
	}

	reportMemory(use: MemoryUse): void {
		this.memoryUse = use;
	}

	holdTopologyCalls(): () => void {
		return this.topologyFaults.hold.inject();
	}

	failTopologyCallsWith(error: unknown): () => void {
		return this.topologyFaults.calls.inject(error);
	}

	failEntryReadsWith(
		error: unknown,
		entry: { readonly topic: string; readonly subscription?: string },
	): () => void {
		return this.topologyFaults.entryReads.inject(
			new EntryReadFailure(error, entry),
		);
	}

	failLengthReadsWith(error: unknown): () => void {
		return this.topologyFaults.lengthReads.inject(error);
	}

	failTimeReadsWith(error: unknown): () => void {
		return this.topologyFaults.timeReads.inject(error);
	}

	holdParkingCalls(): () => void {
		return this.parkingStore.hold();
	}

	holdSweeps(): () => void {
		return this.retentionSweep.holdSweeps();
	}

	failSweepsWith(error: unknown): () => void {
		return this.retentionSweep.failSweepsWith(error);
	}

	failAcksWith(error: unknown): () => void {
		return this.settlements.acks.inject(error);
	}

	failHandBacksWith(error: unknown): () => void {
		return this.settlements.handBacks.inject(error);
	}

	failParksWith(error: unknown): () => void {
		return this.settlements.parks.inject(error);
	}

	failParkAcknowledgementsWith(error: unknown): () => void {
		return this.settlements.parkAcknowledgements.inject(error);
	}

	loseParkAcknowledgements(): () => void {
		return this.settlements.lostParkAcknowledgements.inject(true);
	}

	holdParks(): () => void {
		return this.settlements.parkHold.inject();
	}

	refusePublishes(cause: PublishRefusedReason): () => void {
		return this.publishFailure.inject(
			(event) => new PublishRefusedError(cause, event),
		);
	}

	rejectPublishes(cause: PublishRejectedReason): () => void {
		return this.publishFailure.inject(
			(event) => new PublishRejectedError(cause, event),
		);
	}

	holdPublishes(): () => void {
		const undo = this.publishHold.inject(true);

		return () => {
			undo();
			this.held.confirm();
		};
	}

	publishesHeld(count: number): Promise<void> {
		return this.held.reached(count);
	}

	deduplicatePublishes(): void {
		this.deduplicating = true;
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		const event: EmittedEvent = { topic, eventId };

		if (!this.connected) throw new PublishRefusedError("disconnected", event);

		const failure = this.publishFailure.maybeValue();
		if (failure !== undefined) throw failure(event);

		if (this.publishHold.maybeValue()) {
			await this.held.hold(new HeldPublish(topic, body));
		}

		if (!this.server.hasTopic(topic)) {
			throw new PublishRejectedError("lost", event);
		}

		if (this.server.isFull(topic, body)) {
			throw new PublishRefusedError("full", event);
		}

		const nowMs = this.clock.now().getTime();

		if (!this.deduplicating) {
			this.server.append(topic, body, nowMs);
			return;
		}

		if (this.server.storedWithinWindow(topic, eventId, nowMs)) return;

		this.server.append(topic, body, nowMs);
		this.server.markStored(topic, eventId, nowMs);
	}

	holdPrepares(affected: (sub: Subscription) => boolean): () => void {
		const released = Promise.withResolvers<void>();
		const undo = this.prepareHold.inject({
			affected,
			released: released.promise,
		});

		return () => {
			undo();
			released.resolve();
		};
	}

	failPrepares(
		affected: (sub: Subscription) => boolean,
		cause: unknown,
	): () => void {
		return this.prepareFailure.inject({ affected, cause });
	}

	holdConsumerStops(): () => void {
		return this.stops.hold.inject();
	}

	failConsumerStopsWith(error: unknown): () => void {
		return this.stops.stops.inject(error);
	}

	refuseReadEndsWith(cause: unknown): () => void {
		return this.stops.readEnds.inject(cause);
	}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		signal.throwIfAborted();

		await this.prepareReleased(sub, signal);

		const failure = this.prepareFailure.maybeValue();
		if (failure?.affected(sub)) throw failure.cause;

		const consumer = new FakeConsumer({
			sub,
			terms,
			deliver,
			instanceId: this.instance.id,
			clock: this.clock,
			server: this.server,
			connection: this.connection,
			deliveries: this.outgoing,
			stops: this.stops,
		});

		this.consumers.add(consumer);

		return consumer;
	}

	lose(
		affected: (sub: Subscription) => boolean,
		cause: TopologyLostError = new TopologyLostError({ lost: ["messages"] }),
	): void {
		this.consumers.lose(affected, cause);
	}

	failReads(affected: (sub: Subscription) => boolean, cause: unknown): void {
		this.consumers.failReads(affected, cause);
	}

	isConsuming(sub: Subscription): boolean {
		return this.consumers.isReading(sub);
	}

	loseNextDelivery(): void {
		this.outgoing.loseNext();
	}

	/** Resolves once nothing is left to deliver now. A retry waits for the clock. */
	idle(): Promise<void> {
		return this.outgoing.idle();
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
		if (message.count <= 1) {
			throw new FakeBrokerMisuseError("fresh-redelivery-count", sub.key());
		}

		const earlier = this.deliveries.findLast(({ id }) => id === message.id);

		return this.deliver(sub, {
			storedAtServerMs: earlier?.storedAtServerMs,
			...message,
		});
	}

	private async deliver(
		sub: Subscription,
		{ id, body, count, storedAtServerMs, invalidFrame }: RepeatedMessage,
	): Promise<FakeDeliveredMessage> {
		const member = this.consumers.receiving(sub);
		const delivered = this.outgoing.message(
			sub,
			{
				entry: {
					id,
					body,
					storedAtServerMs: storedAtServerMs ?? this.clock.now().getTime(),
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
			invalidFrame,
		);

		await member.deliver(delivered);

		return delivered;
	}

	private async prepareReleased(
		sub: Subscription,
		signal: AbortSignal,
	): Promise<void> {
		const hold = this.prepareHold.maybeValue();
		if (!hold?.affected(sub)) return;

		await untilAborted(
			hold.released,
			AbortSignal.any([this.connection.untilClosed, signal]),
		);
	}
}
