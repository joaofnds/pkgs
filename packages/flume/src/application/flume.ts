import { SystemClock } from "../clock/system-clock";
import { JsonCodec } from "../codec/json-codec";
import { DeliveryMode } from "../domain/delivery-mode";
import { EventHandler } from "../domain/event-handler";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { validateName } from "../domain/name";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { Retention } from "../domain/retention";
import { DEFAULT_MAX_ATTEMPTS, RetryPolicy } from "../domain/retry-policy";
import { Subscription } from "../domain/subscription";
import {
	SubscriptionAddress,
	subscriptionKey,
} from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { reconnectDelayMs } from "../mechanism/reconnect-delay";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock, MAX_TIMER_DELAY_MS } from "../ports/clock";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { Bytes, Codec } from "../ports/codec";
import { Broker, MemoryUse } from "../ports/consumer";
import { Declaration } from "../ports/declaration";
import {
	ParkedEntry,
	ParkingPage,
	RedriveOutcome,
} from "../ports/parking-store";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import {
	SubscriptionBacklog,
	SubscriptionGaps,
} from "../ports/retention-sweep";
import { refusedPermission } from "../ports/topology-read-refused-error";
import { TopologyEntryAddress } from "../ports/topology-store";
import { LoggingProbe } from "../probe/logging-probe";
import { SystemRandom } from "../random/system-random";
import { createFlumeInstance } from "./create-flume-instance";
import {
	DeclarationIncompleteError,
	UndeclaredTarget,
} from "./declaration-incomplete-error";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { DECLARATION_REREAD_PERIOD_MS } from "./declaration-reread-period";
import { DeclarationWait, DeclarationWaitOptions } from "./declaration-wait";
import { DeclaredTopics } from "./declared-topics";
import { Declarer, Recreation } from "./declarer";
import { Dispatcher, PublishOptions, publishDeadline } from "./dispatcher";
import { DriftRecord } from "./drift-record";
import { EntryReread } from "./entry-reread";
import { FlumeAlreadyStartedError } from "./flume-already-started-error";
import { FlumeBusyError } from "./flume-busy-error";
import { FlumeOptions, validateFlumeOptions } from "./flume-options";
import { FlumeStoppedError } from "./flume-stopped-error";
import { GuardedProbe } from "./guarded-probe";
import { LossCheckingConsumer } from "./loss-checking-consumer";
import { ParkedMessage, parkedMessage } from "./parked-message";
import { admitParking } from "./parking-admission";
import { PositionRecreatingConsumer } from "./position-recreating-consumer";
import { redriveRules } from "./redrive-rules";
import { RegistrationClosedError } from "./registration-closed-error";
import {
	DeadlineTimer,
	ReservedDeadline,
	ReservedTimers,
	startDeadline,
} from "./reserved-deadline";
import { RetentionSweeper } from "./retention-sweeper";
import { RollbackFailedError } from "./rollback-failed-error";
import { ServerClock } from "./server-clock";
import { StopFailedError } from "./stop-failed-error";
import { TopologyObservation } from "./topology-observation";
import { Worker } from "./worker";
import { SubscriptionHealth } from "./worker-subscription";

export interface RetryOptions {
	/** How many times a message is run before it is parked or dropped: 1 to 20, 5 by default. */
	readonly maxAttempts?: number;
}

export interface SubscribeOptions {
	readonly retry?: RetryOptions;
	readonly delivery?: DeliveryMode;
	readonly from?: SubscriptionStart;
	readonly slots?: number;
	readonly leaseMs?: number;
	readonly handlerDeadlineMs?: number;
	/** How long a parked message is kept before the sweep removes it: 1 hour to 365 days, 14 days by default. */
	readonly parkingAgeMs?: number;
}

export interface StartOptions {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
	readonly declare?: DeclarationMode;
}

export interface RecreateTarget {
	readonly topic: string;
	readonly subscription?: string;
}

export interface RetireTarget {
	readonly topic: string;
	readonly subscription?: string;
}

interface ParkingRequest {
	readonly operation: "parked" | "redrive";
	readonly topic: string;
	readonly subscription: string;
	readonly options: ParkedOptions;
}

export interface DeclareOptions {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
	readonly reconcile?: boolean;
	readonly recreate?: readonly RecreateTarget[];
}

export interface RetireOptions {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
}

export interface ParkedOptions {
	/** How many parked messages to list or redrive, from 1 through `MAX_PARKED_LIMIT`. */
	readonly limit: number;
	/** The position of a message an earlier call returned; the call starts after it. */
	readonly after?: string;
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
}

/** What a redrive did: how many parked messages went back, and those it left parked since they cannot run again. */
export interface RedriveResult {
	readonly moved: number;
	readonly skipped: readonly ParkedMessage[];
}

export const MAX_PARKED_LIMIT = 100;
export const DEFAULT_PARKED_DEADLINE_MS = 30_000;
export const DEFAULT_START_DEADLINE_MS = 30_000;
export const DEFAULT_DECLARE_DEADLINE_MS = 30_000;
export const DEFAULT_RETIRE_DEADLINE_MS = 30_000;
export const DEFAULT_STOP_DEADLINE_MS = 30_000;

export interface TopicOptions {
	readonly retention?: Retention;
	readonly deduplicationWindowMs?: number;
}

export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly broker: Broker;
	private readonly probe: GuardedProbe;
	private readonly clock: Clock;
	private readonly stopDeadline: ReservedDeadline;
	private readonly dispatcher: Dispatcher;
	private readonly worker: Worker;
	private readonly declarer: Declarer;
	private readonly serverClock: ServerClock;
	private readonly declaredTopics: DeclaredTopics;
	private readonly declarationWait: DeclarationWait;
	private readonly positionWait: DeclarationWait;
	private readonly entryReread: EntryReread;
	private readonly sweeper: RetentionSweeper;
	private readonly topics = new Map<string, TopicDeclaration>();
	private readonly subscriptions: Subscription[] = [];
	private readonly drift = new DriftRecord((observation) =>
		this.probe.topologyDrift(observation),
	);
	private registering = true;
	private started = false;
	private running?: Promise<void>;
	private readonly stopping = new AbortController();

	constructor(props: FlumeOptions) {
		validateFlumeOptions(props);
		validateName(props.namespace, "namespace");

		const codec = props.codec ?? new JsonCodec();
		const clock = props.clock ?? new SystemClock();
		const random = props.random ?? new SystemRandom();
		const probe = props.probe ?? new LoggingProbe();

		const publishDeadlineMs = publishDeadline(props.publishDeadlineMs);
		const { stopDeadlineMs = DEFAULT_STOP_DEADLINE_MS } = props;
		requireTimerDelay("stopDeadlineMs", stopDeadlineMs);

		const instance = createFlumeInstance({ clock, random });
		const broker = props.broker(instance);

		this.namespace = props.namespace;
		this.instanceId = instance.id;
		this.broker = broker;
		this.probe = new GuardedProbe(probe);
		this.clock = clock;
		this.stopDeadline = new ReservedDeadline("stop", stopDeadlineMs);
		this.serverClock = new ServerClock(broker.topology, clock);
		this.sweeper = new RetentionSweeper({
			instanceId: instance.id,
			store: broker.retention,
			clock,
			random,
			serverClock: this.serverClock,
			failed: (topic, cause) => this.probe.sweepFailed(topic, cause),
			topology: broker.topology,
			counted: (gap) => this.probe.gap(gap),
			expired: (expiry) => this.probe.parkedExpired(expiry),
		});
		this.declaredTopics = new DeclaredTopics(
			broker.topology,
			clock,
			this.sweeper,
		);
		this.dispatcher = new Dispatcher({
			publisher: broker,
			topics: this.declaredTopics,
			codec,
			clock,
			random,
			probe,
			producer: props.namespace,
			publishDeadlineMs,
		});
		this.declarer = new Declarer(broker.topology);
		this.worker = this.consumingWorker({
			codec,
			clock,
			random,
			probe,
		});
		this.declarationWait = this.waitingDeclaration({
			keeps: "declaration",
			handOff: (subscription, mode) =>
				this.positionWait.start([subscription], mode),
			delayMs: () => DECLARATION_REREAD_PERIOD_MS,
		});
		this.positionWait = this.waitingDeclaration({
			keeps: "position",
			handOff: (subscription, mode) =>
				this.declarationWait.start([subscription], mode),
			delayMs: (failedSettles) => reconnectDelayMs(random, failedSettles),
		});
		this.entryReread = new EntryReread({
			clock,
			serverClock: this.serverClock,
			declarer: this.declarer,
			declaration: () => this.declaration(),
			emitted: () => this.declaredTopics.topics(),
			read: (observation) => this.reread(observation),
			failed: (cause) => this.probe.topologyRereadFailed({}, cause),
		});
	}

	private consumingWorker({
		codec,
		clock,
		random,
		probe,
	}: {
		readonly codec: Codec;
		readonly clock: Clock;
		readonly random: Random;
		readonly probe: Probe;
	}): Worker {
		const endingOf = (subscription: Subscription) =>
			this.declarer.endingOf(subscription);

		return new Worker({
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
			codec,
			clock,
			serverClock: this.serverClock,
			random,
			probe,
			lost: (subscription, resource) => {
				void this.sweeper.lost(subscription, resource);
			},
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
		if (!this.registering) throw new RegistrationClosedError();

		const {
			retention = Retention.DEFAULT,
			deduplicationWindowMs,
			...unsupported
		} = options;
		refuseUnsupportedOptions(unsupported, "topic", InvalidDeclarationError);

		if (
			retention.maxBytes !== undefined &&
			!this.broker.topology.capsTopicBytes
		)
			throw new InvalidDeclarationError({
				field: "retention.maxBytes",
				requirement: "unset on a broker that cannot cap a topic's bytes",
			});

		const topic = new Topic(name);
		if (this.topics.has(topic.key()))
			throw new InvalidDeclarationError({
				field: "topic",
				requirement: `declared once per instance, and ${name} already is`,
			});

		this.topics.set(
			topic.key(),
			new TopicDeclaration({
				topic,
				owner: this.namespace,
				retention,
				deduplicationWindowMs,
			}),
		);
		this.declaredTopics.add(topic);
	}

	on(
		topic: string,
		name: string,
		handler: EventHandler,
		options: SubscribeOptions = {},
	): SubscriptionHealth {
		if (!this.registering) throw new RegistrationClosedError();

		const {
			retry = {},
			delivery = DeliveryMode.Competing,
			from,
			slots,
			leaseMs,
			handlerDeadlineMs,
			parkingAgeMs,
			...unsupported
		} = options;
		refuseUnsupportedOptions(unsupported, "subscription");

		const subscription = new Subscription({
			topic: new Topic(topic),
			namespace: this.namespace,
			name,
			handler,
			retry: retryPolicy(retry),
			delivery,
			from,
			slots,
			leaseMs,
			handlerDeadlineMs,
			parkingAgeMs,
		});
		const health = this.worker.register(subscription);
		this.subscriptions.push(subscription);
		this.sweeper.track(subscription.topic);
		return health;
	}

	status() {
		return {
			connected: this.broker.connected,
			memory: observeMemory(this.broker.memory),
			drift: this.drift.current(),
			gaps: this.sweeper.gaps().map(observeGaps),
			backlog: this.sweeper.backlog().map(observeBacklog),
			...this.worker.status(),
		};
	}

	get ended() {
		return this.worker.ended;
	}

	async start(options: StartOptions = {}): Promise<void> {
		this.refuseUnlessIdle();

		const {
			signal,
			deadlineMs = DEFAULT_START_DEADLINE_MS,
			declare = "create",
			...unsupported
		} = options;
		refuseUnsupportedOptions(unsupported, "start");
		requireTimerDelay("start.deadlineMs", deadlineMs);
		requireDeclarationMode(declare);

		this.started = true;
		const timers = new ReservedDeadline("start", deadlineMs).start(this.clock);

		return this.occupy(
			this.within(timers, signal, (bounded) =>
				this.run(declare, bounded, timers),
			),
		);
	}

	async declare(options: DeclareOptions = {}): Promise<void> {
		this.refuseUnlessIdle();

		const {
			signal,
			deadlineMs = DEFAULT_DECLARE_DEADLINE_MS,
			reconcile = false,
			recreate = [],
			...unsupported
		} = options;
		refuseUnsupportedOptions(unsupported, "declare");
		requireTimerDelay("declare.deadlineMs", deadlineMs);
		if (reconcile && recreate.length > 0)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: "a declaration of its own, apart from a reconcile",
			});
		const recreated = this.recreation(recreate);
		const declaring = reconcile
			? () => this.declarer.reconcile(this.declaration())
			: () =>
					this.declarer.declare(this.declaration(), { recreate: recreated });

		return this.occupy(
			this.within(
				startDeadline(this.clock, "declare", deadlineMs),
				signal,
				(bounded) =>
					this.whileConnected(bounded, () => this.declareOnce(declaring)),
			),
		);
	}

	async retire(
		targets: readonly RetireTarget[],
		options: RetireOptions = {},
	): Promise<void> {
		this.refuseUnlessIdle();

		const {
			signal,
			deadlineMs = DEFAULT_RETIRE_DEADLINE_MS,
			...unsupported
		} = options;
		refuseUnsupportedOptions(unsupported, "retire");
		requireTimerDelay("retire.deadlineMs", deadlineMs);
		const retirements = targets.map((target) => this.retirement(target));

		return this.occupy(
			this.within(
				startDeadline(this.clock, "retire", deadlineMs),
				signal,
				(bounded) =>
					this.whileConnected(bounded, () => this.retireOnce(retirements)),
			),
		);
	}

	/**
	 * Lists the subscription's parked messages, oldest first, through the
	 * connected broker. Rejects with `ParkingRejectedError` unless the topic
	 * and the subscription are active and the subscription is competing.
	 */
	async parked(
		topic: string,
		subscription: string,
		options: ParkedOptions,
	): Promise<readonly ParkedMessage[]> {
		const entries = await this.throughParking(
			{ operation: "parked", topic, subscription, options },
			(address, page, bounded) => this.listParked(address, page, bounded),
		);
		return entries.map(parkedMessage);
	}

	private async listParked(
		address: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		const [topic, subscription] = await Promise.all([
			this.broker.topology.readEntry({ kind: "topic", topic: address.topic }),
			this.broker.topology.readEntry({
				kind: "subscription",
				subscription: address,
			}),
		]);
		admitParking({ topic, subscription });

		return this.broker.parking.list(address, page, signal);
	}

	/**
	 * Sends up to `limit` of the subscription's oldest parked messages back
	 * to it alone, each as a first attempt, reading past those that cannot
	 * run again, which stay parked and come back as skipped.
	 * Rejects with `ParkingRejectedError` unless the topic and the
	 * subscription are active and the subscription is competing.
	 */
	async redrive(
		topic: string,
		subscription: string,
		options: ParkedOptions,
	): Promise<RedriveResult> {
		const outcome = await this.throughParking(
			{ operation: "redrive", topic, subscription, options },
			(address, page, bounded) =>
				this.redrivePastSkipped(address, page, bounded),
		);
		return {
			moved: outcome.moved,
			skipped: outcome.skipped.map(parkedMessage),
		};
	}

	/** Redrives page after page, each starting after the last entry the one before it read, until `page.limit` messages moved or the parking has nothing left to read, so entries it skips never hold back the ones behind them. */
	private async redrivePastSkipped(
		address: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<RedriveOutcome> {
		let moved = 0;
		const skipped: ParkedEntry[] = [];
		let after = page.after;
		while (moved < page.limit) {
			const limit = page.limit - moved;
			const batch = await this.broker.parking.redrive(
				address,
				after === undefined ? { limit } : { limit, after },
				redriveRules,
				signal,
			);
			moved += batch.moved;
			skipped.push(...batch.skipped);
			if (batch.last === undefined) break;

			after = batch.last;
		}

		return { moved, skipped };
	}

	private async throughParking<T>(
		{ operation, topic, subscription, options }: ParkingRequest,
		call: (
			address: SubscriptionAddress,
			page: ParkingPage,
			bounded: AbortSignal,
		) => Promise<T>,
	): Promise<T> {
		const {
			limit,
			after,
			signal,
			deadlineMs = DEFAULT_PARKED_DEADLINE_MS,
			...unsupported
		} = options;
		refuseUnsupportedOptions(unsupported, operation);
		requireTimerDelay(`${operation}.deadlineMs`, deadlineMs);
		requireParkedLimit(`${operation}.limit`, limit);
		const address = new SubscriptionAddress({
			topic: new Topic(topic),
			namespace: this.namespace,
			name: subscription,
		});
		const page: ParkingPage =
			after === undefined ? { limit } : { limit, after };

		return this.within(
			startDeadline(this.clock, operation, deadlineMs),
			signal,
			async (bounded) => {
				bounded.throwIfAborted();
				return untilAborted(call(address, page, bounded), bounded);
			},
		);
	}

	private refuseUnlessIdle(): void {
		if (this.started) throw new FlumeAlreadyStartedError();
		if (this.running) throw new FlumeBusyError();
		this.stopping.signal.throwIfAborted();
	}

	private occupy(work: Promise<void>): Promise<void> {
		this.registering = false;
		const running = work.finally(() => {
			this.running = undefined;
		});
		this.running = running;
		return running;
	}

	private retirement(target: RetireTarget): () => Promise<void> {
		const topic = new Topic(target.topic);
		if (target.subscription === undefined)
			return () => this.declarer.retireTopic(topic, this.namespace);

		const subscription = new SubscriptionAddress({
			topic,
			namespace: this.namespace,
			name: target.subscription,
		});
		return () => this.declarer.retire(subscription);
	}

	async stop(): Promise<void> {
		const timers = this.stopDeadline.start(this.clock);
		this.stopping.abort(new FlumeStoppedError());

		try {
			await untilAborted(
				this.running ?? Promise.resolve(),
				timers.deadline,
			).catch(() => {});
			const windingDown = await this.windDown(timers);
			const closing = await Promise.allSettled([
				this.broker.close(timers.deadline),
			]);

			const rejections = new Set<unknown>();
			for (const result of [...windingDown, ...closing])
				if (result.status === "rejected") rejections.add(result.reason);
			const failures = [...rejections];

			if (failures.length > 1) throw new StopFailedError(failures);
			if (failures.length === 1) throw failures[0];
		} finally {
			timers.cancel();
		}
	}

	private windDown(
		timers: ReservedTimers,
	): Promise<PromiseSettledResult<void>[]> {
		const worker = untilAborted(
			this.worker.stop(timers.cutoff),
			timers.deadline,
		);
		this.declarationWait.stop();
		this.positionWait.stop();
		this.entryReread.stop();
		this.sweeper.stop();

		return Promise.allSettled([
			worker,
			this.declarationWait.drained(timers.deadline),
			this.positionWait.drained(timers.deadline),
			this.sweeper.drained(timers.deadline),
		]);
	}

	private async within<T>(
		timer: DeadlineTimer,
		caller: AbortSignal | undefined,
		work: (signal: AbortSignal) => Promise<T>,
	): Promise<T> {
		const sources = [timer.deadline, this.stopping.signal];
		if (caller) sources.push(caller);
		const signal = AbortSignal.any(sources);

		try {
			return await work(signal);
		} finally {
			timer.cancel();
		}
	}

	private async whileConnected(
		signal: AbortSignal,
		work: () => Promise<void>,
	): Promise<void> {
		try {
			await this.broker.connect(signal);
			await untilAborted(work(), signal);
		} catch (failure) {
			await this.closeAfter(failure, signal);
		}

		await this.broker.close(signal);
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

	private recreation(targets: readonly RecreateTarget[]): Recreation {
		const topics: TopicDeclaration[] = [];
		const subscriptions: Subscription[] = [];
		for (const { topic, subscription } of targets) {
			if (subscription === undefined) topics.push(this.declaredTopic(topic));
			else subscriptions.push(this.registered({ topic, subscription }));
		}

		return { topics, subscriptions };
	}

	private declaredTopic(name: string): TopicDeclaration {
		const declaration = [...this.topics.values()].find(
			({ topic }) => topic.name === name,
		);
		if (declaration === undefined)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `topics this instance declared, and ${name} is not one`,
			});

		return declaration;
	}

	private registered(target: Required<RecreateTarget>): Subscription {
		const subscription = this.subscriptions.find(
			(registered) =>
				registered.topic.name === target.topic &&
				registered.name === target.subscription,
		);
		if (subscription === undefined)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `subscriptions this instance registered, and ${target.topic} ${target.subscription} is not one`,
			});

		return subscription;
	}

	private waitingDeclaration(
		cadence: Pick<DeclarationWaitOptions, "keeps" | "handOff" | "delayMs">,
	): DeclarationWait {
		return new DeclarationWait({
			...cadence,
			clock: this.clock,
			declarer: this.declarer,
			waits: (subscription) => this.worker.waits(subscription),
			admit: (subscription, { terms, retentions }) =>
				this.worker.admit(subscription, terms, retentions),
			end: (end) => this.worker.end(end),
			refuse: (subscription, cause) => this.worker.refuse(subscription, cause),
			failed: (subscription, cause) =>
				this.probe.topologyRereadFailed(
					{
						topic: subscription.topic.name,
						namespace: subscription.namespace,
						subscription: subscription.name,
					},
					cause,
				),
			drifted: (drift) => this.drift.add(drift),
		});
	}

	private async declareOnce(
		declaring: () => Promise<DeclarationOutcome>,
	): Promise<void> {
		const outcome = await declaring();
		this.drift.add(outcome.drift);

		const undeclared = undeclaredTargets(outcome);
		if (undeclared.length > 0) throw new DeclarationIncompleteError(undeclared);
	}

	private async retireOnce(
		retirements: readonly (() => Promise<void>)[],
	): Promise<void> {
		for (const retire of retirements) await retire();
	}

	private declaration(): Declaration {
		return {
			topics: [...this.topics.values()],
			subscriptions: [...this.subscriptions],
		};
	}

	private reread({
		drift,
		unread,
		retired,
		terms,
		retentions,
	}: TopologyObservation): void {
		this.worker.governTerms(terms);
		this.worker.governRetentions(retentions);
		this.declaredTopics.govern(retentions);
		this.drift.replace(
			drift,
			unread.map(({ source }) => source),
		);
		for (const address of retired)
			for (const subscription of this.subscriptionsAt(address))
				this.worker.end({ subscription, reason: "retired" });

		for (const { address, source, cause } of unread) {
			if (!refusedPermission(cause)) {
				this.probe.topologyRereadFailed(source, cause);
				continue;
			}

			for (const subscription of this.subscriptionsAt(address))
				this.worker.refuse(subscription, cause);
		}
	}

	private subscriptionsAt(address: TopologyEntryAddress): Subscription[] {
		if (address.kind === "topic")
			return this.subscriptions.filter(({ topic }) =>
				topic.equals(address.topic),
			);

		const key = subscriptionKey(address.subscription);
		return this.subscriptions.filter(
			(subscription) => subscription.key() === key,
		);
	}

	private async run(
		mode: DeclarationMode,
		signal: AbortSignal,
		timers: ReservedTimers,
	): Promise<void> {
		try {
			await this.broker.connect(signal);
			await untilAborted(this.serverClock.sample(), signal);
			const {
				drift,
				waiting,
				refusedPositions,
				ended,
				endedTopics,
				terms,
				retentions,
			} = await untilAborted(
				mode === "verify"
					? this.declarer.verify(this.declaration())
					: this.declarer.declareToStart(this.declaration()),
				signal,
			);
			this.drift.add(drift);
			for (const { topic } of endedTopics) this.declaredTopics.forget(topic);
			this.declaredTopics.govern(retentions);

			const refused = refusedPositions.map(({ subscription }) => subscription);
			await this.worker.start(
				{ waiting: [...waiting, ...refused], ended, terms, retentions },
				{
					cutoff: AbortSignal.any([signal, timers.cutoff]),
					deadline: timers.deadline,
				},
			);
			this.declarationWait.start(waiting, mode);
			this.positionWait.start(refused, mode);
			this.entryReread.start();
			this.sweeper.start();
		} catch (failure) {
			if (this.stopping.signal.aborted) throw failure;

			await this.closeAfter(failure, signal);
		}
	}
}

function observeGaps({ subscription, totals, parked }: SubscriptionGaps) {
	return Object.freeze({
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		subscription: subscription.name,
		neverDelivered: Object.freeze({ ...totals.neverDelivered }),
		removedWhilePending: Object.freeze({ ...totals.removedWhilePending }),
		unknown: Object.freeze({
			count: totals.unknown,
			bound: "unknown" as const,
		}),
		parkedExpired: Object.freeze({
			count: parked.expired,
			bound: "exact" as const,
		}),
		parkedUnknown: Object.freeze({
			count: parked.unknown,
			bound: "unknown" as const,
		}),
	});
}

function observeMemory(memory: MemoryUse | undefined) {
	if (memory === undefined) return undefined;

	const { usedBytes, maxBytes } = memory;
	return Object.freeze({ usedBytes, maxBytes });
}

function observeBacklog({ subscription, lag, parked }: SubscriptionBacklog) {
	return Object.freeze({
		topic: subscription.topic.name,
		namespace: subscription.namespace,
		subscription: subscription.name,
		lag,
		parked,
	});
}

function undeclaredTargets({
	endedTopics,
	ended,
	waiting,
}: DeclarationOutcome): readonly UndeclaredTarget[] {
	return [
		...endedTopics.map(({ topic, reason }) => ({ topic: topic.name, reason })),
		...ended.map(({ subscription, reason }) => ({
			topic: subscription.topic.name,
			subscription: subscription.name,
			reason,
		})),
		...waiting.map((subscription) => ({
			topic: subscription.topic.name,
			subscription: subscription.name,
			reason: "not-declared" as const,
		})),
	];
}

function requireDeclarationMode(mode: DeclarationMode): void {
	if (mode !== "create" && mode !== "verify")
		throw new InvalidFlumeConfigurationError({
			field: "start.declare",
			requirement: "create or verify",
		});
}

function requireParkedLimit(field: string, limit: number): void {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PARKED_LIMIT)
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an integer from 1 through ${MAX_PARKED_LIMIT}`,
		});
}

function requireTimerDelay(field: string, ms: number): void {
	if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMER_DELAY_MS)
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an integer from 1 through ${MAX_TIMER_DELAY_MS} ms`,
		});
}

function retryPolicy(retry: RetryOptions): RetryPolicy {
	if (typeof retry !== "object" || retry === null)
		throw new InvalidFlumeConfigurationError({
			field: "subscription.retry",
			requirement: "an object of retry options",
		});

	const { maxAttempts = DEFAULT_MAX_ATTEMPTS, ...unsupported } = retry;
	refuseUnsupportedOptions(unsupported, "subscription.retry");

	return new RetryPolicy({ maxAttempts });
}
