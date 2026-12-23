import { EventHandler } from "../domain/event-handler";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import { Broker } from "../ports/consumer";
import { ParkingPage } from "../ports/parking-store";
import { whileConnected } from "./broker-connection";
import { createFlumeInstance } from "./create-flume-instance";
import { DeclarationIncompleteError } from "./declaration-incomplete-error";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclareOptions, parseDeclareOptions } from "./declare-options";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { Dispatcher, PublishOptions } from "./dispatcher";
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
import { ParkedMessage, parkedMessage } from "./parked-message";
import {
	ParkedOptions,
	ParkingOperation,
	parseParkedOptions,
} from "./parked-options";
import { PositionRecreatingConsumer } from "./position-recreating-consumer";
import { Reconciler } from "./reconciler";
import { Registrations } from "./registrations";
import { ReservedDeadline, startDeadline } from "./reserved-deadline";
import { RetentionSweeper } from "./retention-sweeper";
import {
	parseRetireOptions,
	RetireOptions,
	RetireTarget,
} from "./retire-options";
import { Retirer } from "./retirer";
import { ServerClock } from "./server-clock";
import { parseStartOptions, StartOptions } from "./start-options";
import { parseSubscribeOptions, SubscribeOptions } from "./subscribe-options";
import { SubscriptionParking } from "./subscription-parking";
import { SubscriptionTarget } from "./subscription-target";
import { parseTopicOptions, TopicOptions } from "./topic-options";
import { TopologyObserver } from "./topology-observer";
import { TopologyRecord } from "./topology-record";
import { TopologyUpkeep } from "./topology-upkeep";
import { undeclaredTargets } from "./undeclared-targets";
import { Worker, WorkerOptions } from "./worker";
import { SubscriptionHealth } from "./worker-subscription";

/** What a redrive did: how many parked messages went back, and those it left parked since they cannot run again. */
export interface RedriveResult {
	readonly moved: number;
	readonly skipped: readonly ParkedMessage[];
}

interface ParkingRequest {
	readonly operation: ParkingOperation;
	readonly target: SubscriptionTarget;
	readonly options: ParkedOptions;
}

interface ConnectedOperation {
	readonly operation: "declare" | "retire";
	readonly deadlineMs: number;
	readonly signal?: AbortSignal;
}

type WorkerServices = Omit<WorkerOptions, "consumer" | "lost">;

export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly broker: Broker;
	private readonly clock: Clock;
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
		const {
			namespace,
			broker: brokerFor,
			codec,
			clock,
			random,
			probe,
			publishDeadlineMs,
			stopDeadlineMs,
		} = parseFlumeOptions(options);
		const instance = createFlumeInstance({ clock, random });
		const broker = brokerFor(instance);
		const { topology } = broker;
		const guarded = new GuardedProbe(probe);
		const services = {
			codec,
			clock,
			random,
			probe: guarded,
			serverClock: new ServerClock(topology, clock),
		};

		this.namespace = namespace;
		this.instanceId = instance.id;
		this.broker = broker;
		this.clock = clock;
		this.stopDeadline = new ReservedDeadline("stop", stopDeadlineMs);
		this.drift = new DriftRecord((drift) => guarded.topologyDrift(drift));
		this.sweeper = new RetentionSweeper({
			...services,
			instanceId: instance.id,
			store: broker.retention,
			topology,
			failed: (topic, cause) => guarded.sweepFailed(topic, cause),
			counted: (gap) => guarded.gap(gap),
			expired: (expiry) => guarded.parkedExpired(expiry),
		});
		this.declaredTopics = new DeclaredTopics(topology, clock, this.sweeper);
		this.dispatcher = new Dispatcher({
			...services,
			publisher: broker,
			topics: this.declaredTopics,
			producer: namespace,
			publishDeadlineMs,
		});
		this.declarer = new Declarer(topology);
		this.reconciler = new Reconciler(topology);
		this.retirer = new Retirer(topology);
		this.worker = this.consumingWorker(services);
		this.parking = new SubscriptionParking(broker.parking, topology);

		const running = {
			...services,
			declarer: this.declarer,
			registrations: this.registrations,
			topics: this.declaredTopics,
			worker: this.worker,
			drift: this.drift,
		};

		this.lifecycle = new InstanceLifecycle({
			...running,
			broker,
			work: this.work,
			sweeper: this.sweeper,
			upkeep: new TopologyUpkeep({
				...running,
				observer: new TopologyObserver(topology),
			}),
		});
	}

	async emit(
		topic: string,
		payload: unknown,
		options?: PublishOptions,
	): Promise<void> {
		return this.dispatcher.dispatch(new Topic(topic), payload, options);
	}

	async emitEncoded(
		topic: string,
		payload: Bytes,
		options?: PublishOptions,
	): Promise<void> {
		return this.dispatcher.dispatchEncoded(new Topic(topic), payload, options);
	}

	topic(name: string, options: TopicOptions = {}): void {
		this.registrations.requireOpen();
		const { retention, deduplicationWindowMs } = parseTopicOptions(options);
		if (
			retention.maxBytes !== undefined &&
			!this.broker.topology.capsTopicBytes
		)
			throw new InvalidDeclarationError({
				field: "retention.maxBytes",
				requirement: "unset on a broker that cannot cap a topic's bytes",
			});

		const topic = new Topic(name);
		const declaration = new TopicDeclaration({
			topic,
			owner: this.namespace,
			retention,
			deduplicationWindowMs,
		});

		this.registrations.addTopic(declaration);
		this.declaredTopics.add(topic);
	}

	on(
		target: SubscriptionTarget,
		handler: EventHandler,
		options: SubscribeOptions = {},
	): SubscriptionHealth {
		this.registrations.requireOpen();

		const subscription = new Subscription({
			...parseSubscribeOptions(options),
			topic: new Topic(target.topic),
			namespace: this.namespace,
			name: target.subscription,
			handler,
		});
		const health = this.worker.register(subscription);

		this.registrations.addSubscription(subscription);
		this.sweeper.track(subscription.topic);

		return health;
	}

	status(): FlumeStatus {
		return {
			connected: this.broker.connected,
			memory: memoryStatus(this.broker.memory),
			drift: this.drift.current(),
			gaps: this.sweeper.gaps().map(gapStatus),
			backlog: this.sweeper.backlog().map(backlogStatus),
			...this.worker.status(),
		};
	}

	get ended() {
		return this.worker.ended;
	}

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

	async declare(options: DeclareOptions = {}): Promise<void> {
		this.work.requireIdle();
		const { signal, deadlineMs, reconcile, recreate } =
			parseDeclareOptions(options);
		const recreation = this.registrations.recreation(recreate);
		const declaration = this.registrations.declaration();

		return this.whileConnected(
			{ operation: "declare", deadlineMs, signal },
			async () =>
				this.requireDeclared(
					reconcile
						? await this.reconciler.reconcile(declaration)
						: await this.declarer.declare(declaration, {
								recreate: recreation,
							}),
				),
		);
	}

	async retire(
		targets: readonly RetireTarget[],
		options: RetireOptions = {},
	): Promise<void> {
		this.work.requireIdle();
		const { signal, deadlineMs } = parseRetireOptions(options);
		const retirements = targets.map((target) => this.retirement(target));

		return this.whileConnected(
			{ operation: "retire", deadlineMs, signal },
			async () => {
				for (const retire of retirements) await retire();
			},
		);
	}

	/**
	 * Lists the subscription's parked messages, oldest first, through the
	 * connected broker. Rejects with `ParkingRejectedError` unless the topic
	 * and the subscription are active and the subscription is competing.
	 */
	async parked(
		target: SubscriptionTarget,
		options: ParkedOptions,
	): Promise<readonly ParkedMessage[]> {
		const entries = await this.throughParking(
			{ operation: "parked", target, options },
			(address, page, bounded) => this.parking.list(address, page, bounded),
		);

		return entries.map(parkedMessage);
	}

	/**
	 * Sends up to `limit` of the subscription's oldest parked messages back
	 * to it alone, each as a first attempt, reading past those that cannot
	 * run again, which stay parked and come back as skipped.
	 * Rejects with `ParkingRejectedError` unless the topic and the
	 * subscription are active and the subscription is competing.
	 */
	async redrive(
		target: SubscriptionTarget,
		options: ParkedOptions,
	): Promise<RedriveResult> {
		const { moved, skipped } = await this.throughParking(
			{ operation: "redrive", target, options },
			(address, page, bounded) => this.parking.redrive(address, page, bounded),
		);

		return { moved, skipped: skipped.map(parkedMessage) };
	}

	async stop(): Promise<void> {
		const timers = this.stopDeadline.start(this.clock);

		this.registrations.close();

		return this.lifecycle.stop(timers);
	}

	private consumingWorker(services: WorkerServices): Worker {
		const { clock, random } = services;
		const { topology } = this.broker;
		const record = new TopologyRecord(topology);
		const endingOf = (subscription: Subscription) =>
			record.endingOf(subscription);

		return new Worker({
			...services,
			consumer: new LossCheckingConsumer(
				new PositionRecreatingConsumer({
					consumer: this.broker,
					endingOf,
					recreate: (subscription) =>
						topology.createPosition(subscription, "new"),
					lost: (subscription) => {
						void this.sweeper.lost(subscription, "messages");
					},
					clock,
					random,
				}),
				endingOf,
				clock,
			),
			lost: (subscription, resource) => {
				void this.sweeper.lost(subscription, resource);
			},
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
		const { page, signal, deadlineMs } = parseParkedOptions(operation, options);
		const address = this.addressOf(
			new Topic(target.topic),
			target.subscription,
		);

		return this.work.within(
			startDeadline(this.clock, operation, deadlineMs),
			signal,
			async (bounded) => {
				bounded.throwIfAborted();

				return untilAborted(call(address, page, bounded), bounded);
			},
		);
	}

	private retirement(target: RetireTarget): () => Promise<void> {
		const topic = new Topic(target.topic);

		if (target.subscription === undefined)
			return () => this.retirer.retireTopic(topic, this.namespace);

		const subscription = this.addressOf(topic, target.subscription);

		return () => this.retirer.retire(subscription);
	}

	private addressOf(topic: Topic, name: string): SubscriptionAddress {
		return new SubscriptionAddress({ topic, namespace: this.namespace, name });
	}

	private whileConnected(
		{ operation, deadlineMs, signal }: ConnectedOperation,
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

	private requireDeclared(outcome: DeclarationOutcome): void {
		this.drift.add(outcome.drift);

		const undeclared = undeclaredTargets(outcome);
		if (undeclared.length > 0) throw new DeclarationIncompleteError(undeclared);
	}
}
