import { EventHandler } from "../domain/event-handler";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { TopicDeclaration } from "../domain/topic-declaration";
import { payloadParseOf, topicOf, TypedTopic } from "../domain/typed-topic";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { Bytes, Codec } from "../ports/codec";
import { Broker } from "../ports/consumer";
import { ParkingPage } from "../ports/parking-store";
import { TopologyEntryAddress } from "../ports/topology-store";
import { whileConnected } from "./broker-connection";
import { createFlumeInstance } from "./create-flume-instance";
import { DeclarationIncompleteError } from "./declaration-incomplete-error";
import { DeclarationReport } from "./declaration-outcome";
import { DeclareOptions, parseDeclareOptions } from "./declare-options";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { Dispatcher } from "./dispatcher";
import { DriftRecord } from "./drift-record";
import { FlumeOptions, parseFlumeOptions } from "./flume-options";
import {
	backlogStatus,
	FlumeStatus,
	gapStatus,
	memoryStatus,
} from "./flume-status";
import { GuardedProbe } from "./guarded-probe";
import { InstanceLifecycle } from "./instance-lifecycle";
import { InstanceWork } from "./instance-work";
import { LossCheckingConsumer } from "./loss-checking-consumer";
import { OutageBuffer } from "./outage-buffer";
import { ParkedMessage, parkedMessage } from "./parked-message";
import {
	ParkedOptions,
	ParkingOperation,
	parkingRefusal,
	parseParkedOptions,
} from "./parked-options";
import { PositionRecreatingConsumer } from "./position-recreating-consumer";
import { PublishOptions } from "./publish-options";
import { Reconciler } from "./reconciler";
import { Registrations } from "./registrations";
import { ReservedDeadline, startDeadline } from "./reserved-deadline";
import { RetentionSweeper } from "./retention-sweeper";
import { parseRetireOptions, RetireOptions } from "./retire-options";
import { Retirer } from "./retirer";
import { ServerClock } from "./server-clock";
import { parseStartOptions, StartOptions } from "./start-options";
import { parseSubscribeOptions, SubscribeOptions } from "./subscribe-options";
import { SubscriptionParking } from "./subscription-parking";
import { SubscriptionTarget } from "./subscription-target";
import { subscriptionAddress, targetAddress } from "./target-address";
import { parseTopicOptions, TopicOptions } from "./topic-options";
import { TopicTarget } from "./topic-target";
import { TopologyObserver } from "./topology-observer";
import { TopologyRecord } from "./topology-record";
import { TopologyUpkeep, TopologyUpkeepOptions } from "./topology-upkeep";
import { undeclaredTargets } from "./undeclared-targets";
import { Worker, WorkerOptions } from "./worker";
import { SubscriptionHealth } from "./worker-subscription";

export interface RedriveResult {
	readonly moved: number;
	/** What Flume cannot read. It stays parked. */
	readonly skipped: readonly ParkedMessage[];
}

interface ParkingRequest {
	readonly operation: ParkingOperation;
	readonly target: SubscriptionTarget;
	readonly options: ParkedOptions;
}

interface DeployStep {
	readonly operation: "declare" | "retire";
	readonly deadlineMs: number;
	readonly signal?: AbortSignal;
}

type WorkerServices = Omit<WorkerOptions, "consumer" | "lost">;

type UpkeepServices = Pick<
	TopologyUpkeepOptions,
	"clock" | "random" | "serverClock" | "probe"
>;

/** One instance of a service. It runs once, so build another to start again. */
export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly broker: Broker;
	private readonly codec: Codec;
	private readonly clock: Clock;
	private readonly probe: GuardedProbe;
	private readonly stopDeadline: ReservedDeadline;
	private readonly drift: DriftRecord;
	private readonly sweeper: RetentionSweeper;
	private readonly declaredTopics: DeclaredTopics;
	private readonly dispatcher: Dispatcher;
	private readonly declarer: Declarer;
	private readonly reconciler: Reconciler;
	private readonly retirer: Retirer;
	private readonly worker: Worker;
	private readonly parking: SubscriptionParking;
	private readonly lifecycle: InstanceLifecycle;
	private readonly registrations = new Registrations();
	private readonly work = new InstanceWork();

	constructor(options: FlumeOptions) {
		const parsed = parseFlumeOptions(options);
		const { namespace, codec, clock, random } = parsed;
		const instance = createFlumeInstance({ clock, random });
		const broker = parsed.broker(instance);
		const topology = broker.topology;
		const probe = new GuardedProbe(parsed.probe);
		const serverClock = new ServerClock(topology, clock);
		const outageBuffer = new OutageBuffer({
			holdMs: parsed.outageBufferMs,
			clock,
			random,
		});

		this.namespace = namespace;
		this.instanceId = instance.id;
		this.broker = broker;
		this.codec = codec;
		this.clock = clock;
		this.probe = probe;
		this.stopDeadline = new ReservedDeadline("stop", parsed.stopDeadlineMs);
		this.drift = new DriftRecord((drift) => probe.topologyDrift(drift));
		this.sweeper = new RetentionSweeper({
			clock,
			random,
			serverClock,
			instanceId: instance.id,
			store: broker.retention,
			topology,
			failed: (topic, cause) => probe.sweepFailed(topic, cause),
			counted: (gap) => probe.gap(gap),
			expired: (expiry) => probe.parkedExpired(expiry),
		});
		this.declaredTopics = new DeclaredTopics(topology, clock, this.sweeper);
		this.dispatcher = new Dispatcher({
			codec,
			clock,
			random,
			probe,
			publisher: broker,
			topics: this.declaredTopics,
			producer: namespace,
			publishDeadlineMs: parsed.publishDeadlineMs,
			outageBuffer,
		});
		this.declarer = new Declarer(topology);
		this.reconciler = new Reconciler(topology, this.declarer);
		this.retirer = new Retirer(topology);
		this.worker = this.consumingWorker({
			codec,
			clock,
			random,
			serverClock,
			probe,
		});
		this.parking = new SubscriptionParking(broker.parking, topology);
		this.lifecycle = new InstanceLifecycle({
			broker,
			work: this.work,
			registrations: this.registrations,
			serverClock,
			declarer: this.declarer,
			drift: this.drift,
			topics: this.declaredTopics,
			outageBuffer,
			worker: this.worker,
			sweeper: this.sweeper,
			upkeep: this.topologyUpkeep({ clock, random, serverClock, probe }),
		});
	}

	/**
	 * Resolves with the event's id once the server stored the event. Rejects with
	 * a `PublishRefusedError` when nothing was stored and you can emit again, a
	 * `PublishRejectedError` when nothing was stored and the cause needs a fix,
	 * and a `PublishUnknownError` when the event may be stored, so emit it again
	 * with the same id. With `outageBufferMs` set, it waits out an outage before it
	 * rejects.
	 */
	async emit<T>(
		topic: string | TypedTopic<T>,
		payload: NoInfer<T>,
		options?: PublishOptions,
	): Promise<string> {
		this.work.requireServing();

		return this.dispatcher.dispatch(topicOf(topic), payload, options);
	}

	/**
	 * Emits a payload the codec wrote earlier, such as one kept in an outbox table,
	 * and ends as `emit()` does.
	 */
	async emitEncoded(
		topic: string | TypedTopic,
		payload: Bytes,
		options?: PublishOptions,
	): Promise<string> {
		this.work.requireServing();

		return this.dispatcher.dispatchEncoded(topicOf(topic), payload, options);
	}

	/**
	 * Makes `start()` and `declare()` create the topic, with this service as its
	 * owner. Leave it out for a topic that another service owns.
	 */
	topic(named: string | TypedTopic, options: TopicOptions = {}): void {
		this.registrations.requireOpen();

		const topic = topicOf(named);
		const declaration = new TopicDeclaration({
			...parseTopicOptions(options),
			topic,
			owner: this.namespace,
		});

		if (
			declaration.retention.maxBytes !== undefined &&
			!this.broker.topology.capsTopicBytes
		) {
			throw new InvalidDeclarationError({
				field: "retention.maxBytes",
				requirement: "unset on a broker that cannot cap a topic's bytes",
			});
		}

		this.registrations.addTopic(declaration);
		this.declaredTopics.add(topic);
	}

	/**
	 * Subscribes this service, before `start()`. Each event goes to one of its
	 * instances, or to all of them on a broadcast subscription. Its payload is what
	 * the topic's `parse` returns.
	 */
	on<T>(
		target: SubscriptionTarget<TypedTopic<T>>,
		handler: EventHandler<NoInfer<T>>,
		options?: SubscribeOptions,
	): SubscriptionHealth;
	/**
	 * Subscribes this service, before `start()`. Each event goes to one of its
	 * instances, or to all of them on a broadcast subscription. Its payload is
	 * `unknown`, since a plain topic name checks nothing.
	 */
	on(
		target: SubscriptionTarget,
		handler: EventHandler,
		options?: SubscribeOptions,
	): SubscriptionHealth;
	on(
		target: SubscriptionTarget,
		handler: EventHandler,
		options: SubscribeOptions = {},
	): SubscriptionHealth {
		this.registrations.requireOpen();

		const { topic, namespace, name } = subscriptionAddress(target, {
			field: "on.target",
			namespace: this.namespace,
		});
		const subscription = new Subscription({
			...parseSubscribeOptions(options),
			topic,
			namespace,
			name,
			parse: payloadParseOf(target.topic),
			handler,
		});
		this.registrations.addSubscription(subscription);

		return this.worker.register(subscription);
	}

	/**
	 * Answers from memory. `gaps` and `backlog` are read from the server about once
	 * a minute.
	 */
	status(): FlumeStatus {
		const { connected, memory } = this.broker;
		return {
			connected,
			memory: memory && memoryStatus(memory),
			drift: this.drift.current(),
			gaps: this.sweeper.gaps().map(gapStatus),
			backlog: this.sweeper.backlog().map(backlogStatus),
			...this.worker.status(),
		};
	}

	/**
	 * Resolves once each subscription is running, waiting or ended, and `status()`
	 * says which.
	 */
	async start(options: StartOptions = {}): Promise<void> {
		this.work.requireIdle();

		const { signal, deadlineMs, declare } = parseStartOptions(options);

		this.registrations.close();

		return this.lifecycle.start({
			mode: declare,
			timers: new ReservedDeadline("start", deadlineMs).start(this.clock),
			signal,
		});
	}

	/**
	 * Creates what `topic()` and `on()` named, and starts nothing. Run it in a
	 * deploy step, on an instance of its own.
	 */
	async declare(options: DeclareOptions = {}): Promise<void> {
		this.work.requireIdle();

		const { signal, deadlineMs, reconcile, recreate } =
			parseDeclareOptions(options);
		const recreation = this.registrations.recreation(
			this.addressesOf(recreate, "declare.recreate"),
		);
		const declaration = this.registrations.declaration();
		const carryOut = reconcile
			? () => this.reconciler.reconcile(declaration)
			: () => this.declarer.declare(declaration, { recreate: recreation });

		return this.deployStep(
			{ operation: "declare", deadlineMs, signal },
			async () => this.requireDeclared(await carryOut()),
		);
	}

	/**
	 * Ends a subscription this service no longer registers, or a topic it owns
	 * whose subscriptions are all retired. Run it in a deploy step, on an instance
	 * of its own.
	 */
	async retire(
		targets: readonly (TopicTarget | SubscriptionTarget)[],
		options: RetireOptions = {},
	): Promise<void> {
		this.work.requireIdle();

		const { signal, deadlineMs } = parseRetireOptions(options);
		const addresses = this.addressesOf(targets, "retire.targets");

		return this.deployStep({ operation: "retire", deadlineMs, signal }, () =>
			this.retireEach(addresses),
		);
	}

	/** Reads the events a subscription gave up on, and leaves them where they are. */
	async parked(
		target: SubscriptionTarget,
		options: ParkedOptions,
	): Promise<readonly ParkedMessage[]> {
		const entries = await this.throughParking(
			{ operation: "parked", target, options },
			(address, page, bounded) => this.parking.list(address, page, bounded),
		);
		return entries.map((entry) => parkedMessage(entry, this.codec));
	}

	/** Hands parked events back to the subscription that gave up on them. */
	async redrive(
		target: SubscriptionTarget,
		options: ParkedOptions,
	): Promise<RedriveResult> {
		const { moved, skipped } = await this.throughParking(
			{ operation: "redrive", target, options },
			(address, page, bounded) => this.parking.redrive(address, page, bounded),
		);
		return {
			moved,
			skipped: skipped.map((entry) => parkedMessage(entry, this.codec)),
		};
	}

	/**
	 * Takes no new events and waits for the running handlers and for what the outage
	 * buffer holds. When `stopDeadlineMs` leaves no more time, it aborts those
	 * handlers and rejects those emits.
	 */
	async stop(): Promise<void> {
		const timers = this.stopDeadline.start(this.clock);

		this.registrations.close();

		return this.lifecycle.stop(timers);
	}

	private consumingWorker(services: WorkerServices): Worker {
		const { clock, random } = services;
		const record = new TopologyRecord(this.broker.topology);
		const endingOf = (subscription: Subscription) =>
			record.endingOf(subscription);

		return new Worker({
			...services,
			consumer: new LossCheckingConsumer({
				consumer: new PositionRecreatingConsumer({
					consumer: this.broker,
					endingOf,
					recreate: async (subscription) => {
						await this.broker.topology.createPosition(subscription, "new");
					},
					lost: (subscription) => {
						void this.sweeper.recordLoss(subscription, "messages");
					},
					clock,
					random,
				}),
				endingOf,
				clock,
				random,
			}),
			lost: (subscription, resource) => {
				void this.sweeper.recordLoss(subscription, resource);
			},
		});
	}

	private topologyUpkeep(services: UpkeepServices): TopologyUpkeep {
		return new TopologyUpkeep({
			...services,
			observer: new TopologyObserver(this.broker.topology),
			registrations: this.registrations,
			topics: this.declaredTopics,
			worker: this.worker,
			drift: this.drift,
		});
	}

	private async throughParking<T>(
		{ operation, target, options }: ParkingRequest,
		call: (
			address: SubscriptionAddress,
			page: ParkingPage,
			bounded: AbortSignal,
		) => Promise<T>,
	): Promise<T> {
		this.work.requireServing();

		const { page, signal, deadlineMs } = parseParkedOptions(operation, options);
		const address = subscriptionAddress(target, {
			field: `${operation}.target`,
			namespace: this.namespace,
		});

		return this.work.within(
			startDeadline(this.clock, operation, deadlineMs),
			signal,
			async (bounded) => {
				try {
					return await untilAborted(call(address, page, bounded), bounded);
				} catch (cause) {
					throw parkingRefusal(operation, cause);
				}
			},
		);
	}

	private addressesOf(
		targets: readonly (TopicTarget | SubscriptionTarget)[],
		field: string,
	): readonly TopologyEntryAddress[] {
		return targets.map((target) =>
			targetAddress(target, { field, namespace: this.namespace }),
		);
	}

	private async retireEach(
		addresses: readonly TopologyEntryAddress[],
	): Promise<void> {
		for (const address of addresses) {
			if (address.kind === "topic") {
				await this.retirer.retireTopic(address.topic, this.namespace);
			} else {
				await this.retirer.retire(address.subscription);
			}
		}
	}

	private deployStep(
		{ operation, deadlineMs, signal }: DeployStep,
		work: () => Promise<void>,
	): Promise<void> {
		this.registrations.close();

		const timer = startDeadline(this.clock, operation, deadlineMs);

		return this.work.occupy(() =>
			this.work.within(timer, signal, (bounded) =>
				whileConnected(this.broker, bounded, work),
			),
		);
	}

	private requireDeclared(report: DeclarationReport): void {
		this.drift.add(report.drift);

		for (const { subscription, state } of report.waiting) {
			this.probe.subscriptionWaiting(subscription, state);
		}

		const undeclared = undeclaredTargets(report);
		if (undeclared.length > 0) throw new DeclarationIncompleteError(undeclared);
	}
}
