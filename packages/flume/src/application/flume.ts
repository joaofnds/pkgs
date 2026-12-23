import { SystemClock } from "../clock/system-clock";
import { JsonCodec } from "../codec/json-codec";
import { EventHandler } from "../domain/event-handler";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { validateName } from "../domain/name";
import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { rejections } from "../mechanism/rejections";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { Bytes } from "../ports/codec";
import { Broker } from "../ports/consumer";
import { ParkingPage } from "../ports/parking-store";
import { LoggingProbe } from "../probe/logging-probe";
import { SystemRandom } from "../random/system-random";
import { createFlumeInstance } from "./create-flume-instance";
import { DeclarationIncompleteError } from "./declaration-incomplete-error";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclareOptions, parseDeclareOptions } from "./declare-options";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { Dispatcher, PublishOptions } from "./dispatcher";
import { DriftRecord } from "./drift-record";
import { FlumeOptions, validateFlumeOptions } from "./flume-options";
import {
	backlogStatus,
	FlumeStatus,
	gapStatus,
	memoryStatus,
} from "./flume-status";
import { GuardedProbe } from "./guarded-probe";
import { InstanceWork } from "./instance-work";
import { LossCheckingConsumer } from "./loss-checking-consumer";
import { ParkedMessage, parkedMessage } from "./parked-message";
import {
	ParkedOptions,
	ParkingOperation,
	parseParkedOptions,
} from "./parked-options";
import { PositionRecreatingConsumer } from "./position-recreating-consumer";
import { publishDeadline } from "./publish-deadline";
import { Reconciler } from "./reconciler";
import { Registrations } from "./registrations";
import { requireTimerDelay } from "./require-timer-delay";
import {
	ReservedDeadline,
	ReservedTimers,
	startDeadline,
} from "./reserved-deadline";
import { RetentionSweeper } from "./retention-sweeper";
import {
	parseRetireOptions,
	RetireOptions,
	RetireTarget,
} from "./retire-options";
import { Retirer } from "./retirer";
import { RollbackFailedError } from "./rollback-failed-error";
import { ServerClock } from "./server-clock";
import { parseStartOptions, StartOptions } from "./start-options";
import { StartSignals } from "./start-plan";
import { StopFailedError } from "./stop-failed-error";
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

const DEFAULT_STOP_DEADLINE_MS = 30_000;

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

export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly broker: Broker;
	private readonly clock: Clock;
	private readonly stopDeadline: ReservedDeadline;
	private readonly serverClock: ServerClock;
	private readonly drift: DriftRecord;
	private readonly sweeper: RetentionSweeper;
	private readonly declaredTopics: DeclaredTopics;
	private readonly dispatcher: Dispatcher;
	private readonly record: TopologyRecord;
	private readonly declarer: Declarer;
	private readonly reconciler: Reconciler;
	private readonly retirer: Retirer;
	private readonly worker: Worker;
	private readonly parking: SubscriptionParking;
	private readonly upkeep: TopologyUpkeep;
	private readonly registrations = new Registrations();
	private readonly work = new InstanceWork();

	constructor(props: FlumeOptions) {
		validateFlumeOptions(props);
		validateName(props.namespace, "namespace");

		const {
			namespace,
			codec = new JsonCodec(),
			clock = new SystemClock(),
			random = new SystemRandom(),
			probe = new LoggingProbe(),
			stopDeadlineMs = DEFAULT_STOP_DEADLINE_MS,
		} = props;
		const publishDeadlineMs = publishDeadline(props.publishDeadlineMs);

		requireTimerDelay("stopDeadlineMs", stopDeadlineMs);

		const instance = createFlumeInstance({ clock, random });
		const broker = props.broker(instance);
		const { topology } = broker;
		const guarded = new GuardedProbe(probe);

		this.namespace = namespace;
		this.instanceId = instance.id;
		this.broker = broker;
		this.clock = clock;
		this.stopDeadline = new ReservedDeadline("stop", stopDeadlineMs);
		this.serverClock = new ServerClock(topology, clock);
		this.drift = new DriftRecord((drift) => guarded.topologyDrift(drift));
		this.sweeper = new RetentionSweeper({
			instanceId: instance.id,
			store: broker.retention,
			clock,
			random,
			serverClock: this.serverClock,
			failed: (topic, cause) => guarded.sweepFailed(topic, cause),
			topology,
			counted: (gap) => guarded.gap(gap),
			expired: (expiry) => guarded.parkedExpired(expiry),
		});
		this.declaredTopics = new DeclaredTopics(topology, clock, this.sweeper);
		this.dispatcher = new Dispatcher({
			publisher: broker,
			topics: this.declaredTopics,
			codec,
			clock,
			random,
			probe: guarded,
			producer: namespace,
			publishDeadlineMs,
		});
		this.record = new TopologyRecord(topology);
		this.declarer = new Declarer(topology);
		this.reconciler = new Reconciler(topology);
		this.retirer = new Retirer(topology);
		this.worker = this.consumingWorker({ codec, clock, random, probe });
		this.parking = new SubscriptionParking(broker.parking, topology);
		this.upkeep = new TopologyUpkeep({
			clock,
			random,
			serverClock: this.serverClock,
			probe: guarded,
			declarer: this.declarer,
			observer: new TopologyObserver(topology),
			registrations: this.registrations,
			topics: this.declaredTopics,
			worker: this.worker,
			drift: this.drift,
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
		const timers = new ReservedDeadline("start", deadlineMs).start(this.clock);

		return this.work.start(() =>
			this.work.within(timers, signal, (bounded) =>
				this.run(declare, bounded, timers),
			),
		);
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

		try {
			await this.work.stop(timers.deadline);
			const windingDown = await this.windDown(timers);
			const closing = await Promise.allSettled([
				this.broker.close(timers.deadline),
			]);

			refuseFailed([...windingDown, ...closing]);
		} finally {
			timers.cancel();
		}
	}

	private consumingWorker(
		services: Pick<WorkerOptions, "codec" | "clock" | "random" | "probe">,
	): Worker {
		const { clock, random } = services;
		const endingOf = (subscription: Subscription) =>
			this.record.endingOf(subscription);

		return new Worker({
			...services,
			consumer: new LossCheckingConsumer(
				new PositionRecreatingConsumer({
					consumer: this.broker,
					endingOf,
					recreate: (subscription) =>
						this.broker.topology.createPosition(subscription, "new"),
					lost: (subscription) => {
						void this.sweeper.lost(subscription, "messages");
					},
					clock,
					random,
				}),
				endingOf,
				clock,
			),
			serverClock: this.serverClock,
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

	private windDown(
		timers: ReservedTimers,
	): Promise<PromiseSettledResult<void>[]> {
		const worker = untilAborted(
			this.worker.stop(timers.cutoff),
			timers.deadline,
		);

		this.upkeep.stop();
		this.sweeper.stop();

		return Promise.allSettled([
			worker,
			this.upkeep.drained(timers.deadline),
			this.sweeper.drained(timers.deadline),
		]);
	}

	private whileConnected(
		{ operation, deadlineMs, signal }: ConnectedOperation,
		work: () => Promise<void>,
	): Promise<void> {
		this.registrations.close();
		const timer = startDeadline(this.clock, operation, deadlineMs);

		return this.work.occupy(() =>
			this.work.within(timer, signal, async (bounded) => {
				try {
					await this.broker.connect(bounded);
					await untilAborted(work(), bounded);
				} catch (failure) {
					await this.closeAfter(failure, bounded);
				}

				await this.broker.close(bounded);
			}),
		);
	}

	private async closeAfter(
		failure: unknown,
		signal: AbortSignal,
	): Promise<never> {
		await this.broker.close(signal).catch((rollback: unknown) => {
			if (rollback instanceof CloseIncompleteError) return;

			throw new RollbackFailedError({ failure, rollback });
		});

		throw failure;
	}

	private requireDeclared(outcome: DeclarationOutcome): void {
		this.drift.add(outcome.drift);

		const undeclared = undeclaredTargets(outcome);
		if (undeclared.length > 0) throw new DeclarationIncompleteError(undeclared);
	}

	private async run(
		mode: DeclarationMode,
		signal: AbortSignal,
		timers: ReservedTimers,
	): Promise<void> {
		try {
			await this.broker.connect(signal);
			await untilAborted(this.serverClock.sample(), signal);
			const outcome = await untilAborted(this.settled(mode), signal);

			this.drift.add(outcome.drift);
			for (const { topic } of outcome.endedTopics)
				this.declaredTopics.forget(topic);
			this.declaredTopics.govern(outcome.retentions);

			await this.consume(outcome, mode, {
				cutoff: AbortSignal.any([signal, timers.cutoff]),
				deadline: timers.deadline,
			});
		} catch (failure) {
			if (this.work.stopped) throw failure;

			await this.closeAfter(failure, signal);
		}
	}

	private settled(mode: DeclarationMode): Promise<DeclarationOutcome> {
		const declaration = this.registrations.declaration();

		return mode === "verify"
			? this.declarer.verify(declaration)
			: this.declarer.declareToStart(declaration);
	}

	private async consume(
		outcome: DeclarationOutcome,
		mode: DeclarationMode,
		signals: StartSignals,
	): Promise<void> {
		const { waiting, ended, terms, retentions } = outcome;
		const refused = outcome.refusedPositions.map(
			({ subscription }) => subscription,
		);

		await this.worker.start(
			{ waiting: [...waiting, ...refused], ended, terms, retentions },
			signals,
		);
		this.upkeep.start({ undeclared: waiting, refusedPosition: refused }, mode);
		this.sweeper.start();
	}
}

function refuseFailed(results: readonly PromiseSettledResult<void>[]): void {
	const failures = [...new Set(rejections(results))];
	if (failures.length > 1) throw new StopFailedError(failures);

	if (failures.length === 1) throw failures[0];
}
