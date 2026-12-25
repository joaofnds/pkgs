import { EventHandler } from "../domain/event-handler";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyTarget } from "../domain/topology-target";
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
import { TopologyObserver } from "./topology-observer";
import { TopologyRecord } from "./topology-record";
import { TopologyUpkeep } from "./topology-upkeep";
import { undeclaredTargets } from "./undeclared-targets";
import { Worker, WorkerOptions } from "./worker";
import { WorkerOutcome } from "./worker-outcome";
import { SubscriptionHealth } from "./worker-subscription";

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
		const guarded = new GuardedProbe(probe);
		const services = {
			codec,
			clock,
			random,
			probe: guarded,
			serverClock: new ServerClock(broker.topology, clock),
		};

		this.namespace = namespace;
		this.instanceId = instance.id;
		this.broker = broker;
		this.codec = codec;
		this.clock = clock;
		this.probe = guarded;
		this.stopDeadline = new ReservedDeadline("stop", stopDeadlineMs);
		this.drift = new DriftRecord((drift) => guarded.topologyDrift(drift));
		this.sweeper = new RetentionSweeper({
			...services,
			instanceId: instance.id,
			store: broker.retention,
			topology: broker.topology,
			failed: (topic, cause) => guarded.sweepFailed(topic, cause),
			counted: (gap) => guarded.gap(gap),
			expired: (expiry) => guarded.parkedExpired(expiry),
		});
		this.declaredTopics = new DeclaredTopics(
			broker.topology,
			clock,
			this.sweeper,
		);
		this.dispatcher = new Dispatcher({
			...services,
			publisher: broker,
			topics: this.declaredTopics,
			producer: namespace,
			publishDeadlineMs,
		});
		this.declarer = new Declarer(broker.topology);
		this.reconciler = new Reconciler(broker.topology);
		this.retirer = new Retirer(broker.topology);
		this.worker = this.consumingWorker(services);
		this.parking = new SubscriptionParking(broker.parking, broker.topology);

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
				observer: new TopologyObserver(broker.topology),
			}),
		});
	}

	async emit(
		topic: string,
		payload: unknown,
		options?: PublishOptions,
	): Promise<void> {
		this.work.requireServing();

		return this.dispatcher.dispatch(new Topic(topic), payload, options);
	}

	async emitEncoded(
		topic: string,
		payload: Bytes,
		options?: PublishOptions,
	): Promise<void> {
		this.work.requireServing();

		return this.dispatcher.dispatchEncoded(new Topic(topic), payload, options);
	}

	topic(name: string, options: TopicOptions = {}): void {
		this.registrations.requireOpen();

		const topic = new Topic(name);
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
			handler,
		});
		const health = this.worker.register(subscription);

		this.registrations.addSubscription(subscription);

		return health;
	}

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

	get ended(): Promise<WorkerOutcome> {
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
		const recreation = this.registrations.recreation(
			this.addressesOf(recreate, "declare.recreate"),
		);
		const declaration = this.registrations.declaration();
		const carryOut = reconcile
			? () => this.reconciler.reconcile(declaration)
			: () => this.declarer.declare(declaration, { recreate: recreation });

		return this.whileConnected(
			{ operation: "declare", deadlineMs, signal },
			async () => this.requireDeclared(await carryOut()),
		);
	}

	async retire(
		targets: readonly TopologyTarget[],
		options: RetireOptions = {},
	): Promise<void> {
		this.work.requireIdle();

		const { signal, deadlineMs } = parseRetireOptions(options);
		const addresses = this.addressesOf(targets, "retire.targets");

		return this.whileConnected(
			{ operation: "retire", deadlineMs, signal },
			() => this.retireEach(addresses),
		);
	}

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
						void this.sweeper.lost(subscription, "messages");
					},
					clock,
					random,
				}),
				endingOf,
				clock,
				random,
			}),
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
		targets: readonly TopologyTarget[],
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

	private requireDeclared(report: DeclarationReport): void {
		this.drift.add(report.drift);

		for (const { subscription, state } of report.waiting) {
			this.probe.subscriptionWaiting(subscription, state);
		}

		const undeclared = undeclaredTargets(report);
		if (undeclared.length > 0) throw new DeclarationIncompleteError(undeclared);
	}
}
