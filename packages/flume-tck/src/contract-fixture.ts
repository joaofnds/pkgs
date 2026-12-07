import {
	Broker,
	BrokerSetting,
	Bytes,
	Clock,
	Codec,
	CountBound,
	DeliveredMessage,
	DeliveryMode,
	Event,
	EventId,
	Flume,
	FlumeInstance,
	JsonCodec,
	Random,
	Retention,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	SystemClock,
	Topic,
	TopicDeclaration,
	TopologyEntry,
	TopologyEntryAddress,
} from "@joaofnds/flume";
import {
	createFlumeInstance,
	DEFAULT_MAX_ATTEMPTS,
	FakeProbe,
} from "@joaofnds/flume/testing";
import { CollectingHandler } from "./collecting-handler";
import { Collector } from "./collector";
import { ContractViolationError } from "./contract-violation-error";
import { Gate } from "./gate";
import { HolderPause } from "./holder-pause";
import { ParkHold } from "./park-hold";
import { PositionDeleteHold } from "./position-delete-hold";
import { BrokerServer } from "./profile";
import {
	changedRecordEntry,
	EntryChange,
	PresentRecordEntry,
	RecordEntry,
	readPresentRecordEntry,
	readRecordEntry,
} from "./record-entry";
import { SweepRendezvous } from "./sweep-rendezvous";
import { SweepTurns } from "./sweep-turns";
import { ConditionWait } from "./wait";

const NAMESPACE = "tck";
const READ_AGAIN_MS = 50;

function rejections(
	settled: readonly PromiseSettledResult<unknown>[],
): unknown[] {
	return settled.flatMap((result) =>
		result.status === "rejected" ? [result.reason] : [],
	);
}

function readAgainLater(): Promise<void> {
	const later = Promise.withResolvers<void>();
	new SystemClock().after(READ_AGAIN_MS, () => later.resolve());
	return later.promise;
}

interface InstanceOptions {
	readonly clock?: Clock;
	readonly codec?: Codec;
	readonly namespace?: string;
	readonly probe?: FakeProbe;
	readonly pause?: HolderPause;
	readonly parks?: ParkHold;
	readonly positionDeletes?: PositionDeleteHold;
	readonly sweeps?: SweepRendezvous;
	readonly turns?: SweepTurns;
	readonly deduplication?: boolean;
	readonly stopDeadlineMs?: number;
}

export interface ContractFixtureOptions {
	readonly server: BrokerServer;
	readonly wait: ConditionWait;
	readonly random: Random;
	readonly retryLatenessMs: number;
	readonly gapCountBound: CountBound;
	readonly capsTopicBytes: boolean;
}

interface SubscriptionOptions {
	readonly namespace?: string;
	readonly leaseMs?: number;
	readonly delivery?: DeliveryMode;
}

export class ContractFixture {
	readonly topic: string;
	readonly retryLatenessMs: number;
	readonly gapCountBound: CountBound;
	readonly capsTopicBytes: boolean;
	private readonly server: BrokerServer;
	private readonly wait: ConditionWait;
	private readonly random: Random;
	private readonly instances: Flume[] = [];
	private direct?: Promise<Broker>;
	private readonly consumers: RunningConsumer[] = [];
	private readonly gates: Gate[] = [];
	private readonly pauses: HolderPause[] = [];
	private readonly parkHolds: ParkHold[] = [];
	private readonly positionDeleteHolds: PositionDeleteHold[] = [];
	private readonly refusals: (() => Promise<void>)[] = [];

	constructor(options: ContractFixtureOptions) {
		this.server = options.server;
		this.wait = options.wait;
		this.random = options.random;
		this.retryLatenessMs = options.retryLatenessMs;
		this.gapCountBound = options.gapCountBound;
		this.capsTopicBytes = options.capsTopicBytes;
		this.topic = `tck.${options.random.id()}`;
	}

	instance(options: InstanceOptions = {}): Flume {
		return this.instanceOn(
			(instance) =>
				options.deduplication
					? this.server.deduplicating(instance)
					: this.server.broker(instance),
			options,
		);
	}

	/** An instance whose acknowledgements the server refuses, as one that dies before they land. */
	async instanceRefusingAcknowledgements(
		options: InstanceOptions = {},
	): Promise<Flume> {
		return this.instanceOn(
			await this.server.refusingAcknowledgements(),
			options,
		);
	}

	/** An instance whose server counts the subscription's next delivery but never hands it over, and how long the instance may take to give up on the reply that carried it. */
	async instanceLosingADelivery(
		name: string,
		options: InstanceOptions = {},
	): Promise<{ app: Flume; readAgainWithinMs: number }> {
		const lost = await this.server.losingADelivery(this.subscription(name));

		return {
			app: this.instanceOn(lost.broker, options),
			readAgainWithinMs: lost.readAgainWithinMs,
		};
	}

	private instanceOn(
		connect: (instance: FlumeInstance) => Broker,
		options: InstanceOptions,
	): Flume {
		const instance = new Flume({
			namespace: options.namespace ?? NAMESPACE,
			broker: (instance) => {
				const broker = connect(instance);
				const paused = options.pause ? options.pause.broker(broker) : broker;
				const parking = options.parks ? options.parks.broker(paused) : paused;

				const deletes = options.positionDeletes
					? options.positionDeletes.broker(parking)
					: parking;

				const sweeps = options.sweeps
					? options.sweeps.broker(deletes)
					: deletes;

				return options.turns ? options.turns.broker(sweeps) : sweeps;
			},
			codec: options.codec ?? new JsonCodec(),
			clock: options.clock,
			random: this.random,
			probe: options.probe ?? new FakeProbe(),
			stopDeadlineMs: options.stopDeadlineMs,
		});

		this.instances.push(instance);
		return instance;
	}

	private directBroker(): Promise<Broker> {
		this.direct ??= this.connectDirect();
		return this.direct;
	}

	private async connectDirect(): Promise<Broker> {
		const broker = this.server.broker(
			createFlumeInstance({ clock: new SystemClock(), random: this.random }),
		);
		await broker.connect(new AbortController().signal);
		return broker;
	}

	private async withDirectBrokers<T>(
		count: number,
		use: (brokers: readonly Broker[]) => Promise<T>,
	): Promise<T> {
		const brokers = await Promise.all(
			Array.from({ length: count }, () => this.connectDirect()),
		);

		const [used] = await Promise.allSettled([use(brokers)]);
		const failures = rejections([used, ...(await this.closed(brokers))]);

		if (failures.length === 0 && used.status === "fulfilled") return used.value;
		if (failures.length === 1 && used.status === "rejected") throw used.reason;
		throw new AggregateError(failures, "the direct brokers did not finish");
	}

	private closed(
		brokers: readonly Broker[],
	): Promise<PromiseSettledResult<void>[]> {
		return Promise.allSettled(
			brokers.map((broker) =>
				this.wait.within("the direct broker closes", (signal) =>
					broker.close(signal),
				),
			),
		);
	}

	handler(
		react: (event: Event) => Promise<void> = async () => {},
	): CollectingHandler {
		return new CollectingHandler(this.collector(), react);
	}

	collector<T>(): Collector<T> {
		return new Collector<T>(this.wait);
	}

	subscription(
		name: string,
		{
			namespace = NAMESPACE,
			leaseMs,
			delivery = DeliveryMode.Competing,
		}: SubscriptionOptions = {},
	): Subscription {
		return new Subscription({
			topic: new Topic(this.topic),
			namespace,
			name,
			handler: this.handler(),
			retry: new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
			delivery,
			leaseMs,
		});
	}

	async serverTime(): Promise<number> {
		const broker = await this.directBroker();
		return broker.topology.serverTime();
	}

	async createResources(
		name: string,
		options: SubscriptionOptions = {},
	): Promise<void> {
		const broker = await this.directBroker();

		await broker.topology.createTopic(this.topicDeclaration());
		await broker.topology.createPosition(
			this.subscription(name, options),
			"new",
		);
	}

	createDriftedTopic(): Promise<readonly BrokerSetting[]> {
		return this.server.createDriftedTopic(new Topic(this.topic));
	}

	deleteTopic(): Promise<void> {
		return this.server.deleteTopic(new Topic(this.topic));
	}

	deletePosition(name: string): Promise<void> {
		return this.server.deletePosition(this.subscription(name));
	}

	deleteInstancePosition(name: string, app: Flume): Promise<void> {
		return this.server.deleteInstancePosition(
			this.subscription(name, { delivery: DeliveryMode.Broadcast }),
			app.instanceId,
		);
	}

	instancePositionRemoved(name: string, app: Flume): Promise<boolean> {
		return this.server.instancePositionRemoved(
			this.subscription(name, { delivery: DeliveryMode.Broadcast }),
			app.instanceId,
		);
	}

	deleteParking(name: string): Promise<void> {
		return this.server.deleteParking(this.subscription(name));
	}

	/** Makes the broker refuse the subscription's parking writes until the returned function, or the fixture's close, lets them through. */
	async refuseParkingWrites(name: string): Promise<() => Promise<void>> {
		const allow = await this.server.refuseParkingWrites(
			this.subscription(name),
		);
		let allowing: Promise<void> | undefined;
		const allowOnce = () => {
			allowing ??= allow();
			return allowing;
		};

		this.refusals.push(allowOnce);
		return allowOnce;
	}

	storeParkedRecord(name: string, record: Uint8Array): Promise<void> {
		return this.server.storeParkedRecord(this.subscription(name), record);
	}

	async parkedCount(name: string): Promise<number> {
		const broker = await this.directBroker();
		const parked = await broker.parking.list(
			this.subscription(name),
			{ limit: 100 },
			new AbortController().signal,
		);

		return parked.length;
	}

	async positionPresent(name: string): Promise<boolean> {
		const broker = await this.directBroker();
		const position = await broker.topology.inspectPosition(
			this.subscription(name),
		);

		return position.kind === "present";
	}

	async topicPresent(): Promise<boolean> {
		const broker = await this.directBroker();
		const topic = await broker.topology.inspectTopic(this.topicDeclaration());

		return topic.kind === "present";
	}

	tombstone(name: string): Promise<void> {
		return this.tombstoneAt(this.subscriptionAddress(name));
	}

	tombstoneTopic(): Promise<void> {
		return this.tombstoneAt(this.topicAddress());
	}

	private async tombstoneAt(address: TopologyEntryAddress): Promise<void> {
		const broker = await this.directBroker();
		const stored = await broker.topology.readEntry(address);
		if (stored.kind === "absent")
			throw new ContractViolationError({
				claim: "the entry to tombstone is present",
				actual: stored,
				expected: "a present entry",
			});

		const tombstone = TopologyEntry.decode(stored.bytes, address.kind)
			.retire()
			.encode();
		const replaced = await broker.topology.replaceEntry(address, {
			current: stored.bytes,
			next: tombstone,
		});
		if (!replaced)
			throw new ContractViolationError({
				claim: "a tombstone written over the entry just read replaces it",
				actual: replaced,
				expected: true,
			});
	}

	async entries(
		name: string,
		{ namespace }: { readonly namespace?: string } = {},
	): Promise<readonly RecordEntry[]> {
		const broker = await this.directBroker();
		const topic = await broker.topology.readEntry(this.topicAddress());
		const subscription = await broker.topology.readEntry(
			this.subscriptionAddress(name, { namespace }),
		);

		return [readRecordEntry(topic), readRecordEntry(subscription)];
	}

	async topicRecord(): Promise<RecordEntry> {
		const broker = await this.directBroker();
		return readRecordEntry(
			await broker.topology.readEntry(this.topicAddress()),
		);
	}

	async topicEntry(): Promise<PresentRecordEntry> {
		return readPresentRecordEntry(await this.topicEntryBytes());
	}

	rewriteTopicEntry(change: EntryChange): Promise<void> {
		return this.rewriteAt(this.topicAddress(), change);
	}

	rewriteSubscriptionEntry(name: string, change: EntryChange): Promise<void> {
		return this.rewriteAt(this.subscriptionAddress(name), change);
	}

	private async rewriteAt(
		address: TopologyEntryAddress,
		change: EntryChange,
	): Promise<void> {
		const broker = await this.directBroker();
		const stored = await this.presentEntryBytes(address);

		const replaced = await broker.topology.replaceEntry(address, {
			current: stored,
			next: changedRecordEntry(stored, change),
		});
		if (!replaced)
			throw new ContractViolationError({
				claim: "an entry written over the entry just read replaces it",
				actual: replaced,
				expected: true,
			});
	}

	async storedEntries(name: string): Promise<readonly string[]> {
		const broker = await this.directBroker();
		const addresses = [this.topicAddress(), this.subscriptionAddress(name)];

		const stored = await Promise.all(
			addresses.map((address) => broker.topology.readEntry(address)),
		);
		return stored.map((entry) =>
			entry.kind === "absent"
				? "absent"
				: new TextDecoder().decode(entry.bytes),
		);
	}

	async replaceTopicEntryConcurrently(writers: number): Promise<number> {
		const read = await this.topicEntryBytes();

		const replaced = await this.withDirectBrokers(writers, (brokers) =>
			Promise.all(
				brokers.map((writer, index) =>
					writer.topology.replaceEntry(this.topicAddress(), {
						current: read,
						next: new TextEncoder().encode(`writer-${index}`),
					}),
				),
			),
		);
		return replaced.filter(Boolean).length;
	}

	private topicEntryBytes(): Promise<Bytes> {
		return this.presentEntryBytes(this.topicAddress());
	}

	private async presentEntryBytes(
		address: TopologyEntryAddress,
	): Promise<Bytes> {
		const broker = await this.directBroker();
		const stored = await broker.topology.readEntry(address);
		if (stored.kind === "absent")
			throw new ContractViolationError({
				claim: "the declared resource has a record entry",
				actual: stored,
				expected: "a present entry",
			});

		return stored.bytes;
	}

	private subscriptionAddress(
		name: string,
		{ namespace }: { readonly namespace?: string } = {},
	): TopologyEntryAddress {
		return {
			kind: "subscription",
			subscription: this.subscription(name, { namespace }),
		};
	}

	private topicAddress(): TopologyEntryAddress {
		return { kind: "topic", topic: new Topic(this.topic) };
	}

	private topicDeclaration(): TopicDeclaration {
		return new TopicDeclaration({
			topic: new Topic(this.topic),
			owner: NAMESPACE,
			retention: Retention.DEFAULT,
		});
	}

	async consume(
		name: string,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		options: SubscriptionOptions = {},
	): Promise<RunningConsumer> {
		await this.createResources(name, options);
		const broker = await this.directBroker();
		const consumer = await broker.consume(
			this.subscription(name, options),
			deliver,
		);

		this.consumers.push(consumer);
		return consumer;
	}

	pause(): HolderPause {
		const pause = new HolderPause({
			extensions: this.collector(),
			handBacks: this.collector(),
			parks: this.collector(),
			deliveries: this.collector(),
		});

		this.pauses.push(pause);
		return pause;
	}

	parkHold(): ParkHold {
		const hold = new ParkHold(this.collector());

		this.parkHolds.push(hold);
		return hold;
	}

	positionDeleteHold(): PositionDeleteHold {
		const hold = new PositionDeleteHold(this.collector());

		this.positionDeleteHolds.push(hold);
		return hold;
	}

	/** Lets the sweeps of `parties` instances run only together, a round at a time. */
	sweepRendezvous(parties: number): SweepRendezvous {
		return new SweepRendezvous(parties, this.collector());
	}

	/** Records each sweep turn the instances given it end. */
	sweepTurns(): SweepTurns {
		return new SweepTurns(this.collector());
	}

	gate(): Gate {
		const gate = new Gate();

		this.gates.push(gate);
		return gate;
	}

	async publish(body: Uint8Array): Promise<void> {
		const broker = await this.directBroker();
		await broker.topology.createTopic(this.topicDeclaration());
		await broker.publish(
			new Topic(this.topic),
			body,
			new EventId({ producer: NAMESPACE, value: this.random.id() }),
		);
	}

	async topicLength(topic = this.topic): Promise<number> {
		const broker = await this.directBroker();
		return broker.topology.topicLength(new Topic(topic));
	}

	/** Reads the length of `topic`, the case's topic by default, until it is `length`, within the delivery timeout plus `afterMs`. */
	topicLengthReaching(
		length: number,
		options?: { afterMs?: number; topic?: string },
	): Promise<void> {
		const topic = options?.topic ?? this.topic;

		return this.readUntil(
			topic === this.topic
				? `the topic holds ${length} messages`
				: `the topic ${topic} holds ${length} messages`,
			async () => (await this.topicLength(topic)) === length,
			options,
		);
	}

	/** Reads `met` again until it resolves true, within the delivery timeout plus `afterMs`. */
	async readUntil(
		condition: string,
		met: () => Promise<boolean>,
		options?: { afterMs?: number },
	): Promise<void> {
		let latest = await met();
		let failure: { readonly cause: unknown } | undefined;
		let reading = true;
		const refreshing = (async () => {
			while (reading && !latest && failure === undefined) {
				await readAgainLater();
				try {
					latest = await met();
				} catch (cause) {
					failure = { cause };
				}
				this.wait.changed();
			}
		})();

		try {
			await this.wait.until(
				condition,
				() => latest || failure !== undefined,
				options,
			);
		} finally {
			reading = false;
			await refreshing;
		}
		if (failure !== undefined) throw failure.cause;
	}

	until(
		condition: string,
		met: () => boolean,
		options?: { afterMs?: number },
	): Promise<void> {
		return this.wait.until(condition, met, options);
	}

	poll(
		condition: string,
		met: () => boolean,
		options?: { afterMs?: number },
	): Promise<void> {
		return this.wait.poll(condition, met, options);
	}

	async close(): Promise<void> {
		for (const gate of this.gates) gate.open();
		for (const pause of this.pauses) pause.resume();
		for (const hold of this.parkHolds) hold.release();
		for (const hold of this.positionDeleteHolds) hold.release();

		const allows = await Promise.allSettled(
			this.refusals.map((allow) => allow()),
		);
		const stops = await Promise.allSettled([
			...this.instances.map((instance) => instance.stop()),
			...this.consumers.map((consumer) => consumer.stop()),
		]);
		const connects = await Promise.allSettled(
			this.direct === undefined ? [] : [this.direct],
		);
		const closes = await this.closed(
			connects.flatMap((connect) =>
				connect.status === "fulfilled" ? [connect.value] : [],
			),
		);
		const failures = rejections([...allows, ...stops, ...connects, ...closes]);

		if (failures.length > 0)
			throw new AggregateError(failures, "the contract fixture did not stop");
	}
}
