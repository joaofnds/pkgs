import { SystemClock } from "../clock/system-clock";
import { JsonCodec } from "../codec/json-codec";
import { DeliveryMode } from "../domain/delivery-mode";
import {
	DeliveryBackoff,
	RetryDelayOptions,
} from "../domain/delivery-settings";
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
import { CancelTimer, Clock, MAX_TIMER_DELAY_MS } from "../ports/clock";
import { CloseIncompleteError } from "../ports/close-incomplete-error";
import { Bytes } from "../ports/codec";
import { Broker } from "../ports/consumer";
import { Declaration } from "../ports/declaration";
import { createFlumeInstance } from "../ports/flume-instance";
import { TopologyDriftObservation } from "../ports/probe";
import { refusedPermission } from "../ports/topology-read-refused-error";
import { TopologyEntryAddress } from "../ports/topology-store";
import { untilAborted } from "../ports/until-aborted";
import { LoggingProbe } from "../probe/logging-probe";
import { SystemRandom } from "../random/system-random";
import {
	DeadlineExceededError,
	DeadlineOperation,
} from "./deadline-exceeded-error";
import {
	DeclarationIncompleteError,
	UndeclaredTarget,
} from "./declaration-incomplete-error";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import { DeclarationWait } from "./declaration-wait";
import { DeclaredTopics } from "./declared-topics";
import { Declarer, Recreation } from "./declarer";
import { Dispatcher, PublishOptions, publishDeadline } from "./dispatcher";
import { EntryReread } from "./entry-reread";
import { FlumeAlreadyStartedError } from "./flume-already-started-error";
import { FlumeBusyError } from "./flume-busy-error";
import { FlumeOptions, validateFlumeOptions } from "./flume-options";
import { FlumeStoppedError } from "./flume-stopped-error";
import { GuardedProbe } from "./guarded-probe";
import { LossCheckingConsumer } from "./loss-checking-consumer";
import { RegistrationClosedError } from "./registration-closed-error";
import { RollbackFailedError } from "./rollback-failed-error";
import { StopFailedError } from "./stop-failed-error";
import { EntrySource, TopologyObservation } from "./topology-observation";
import { Worker } from "./worker";
import { SubscriptionHealth } from "./worker-subscription";

export interface SubscribeOptions {
	readonly retry?: RetryPolicy;
	readonly delivery?: DeliveryMode;
	readonly from?: SubscriptionStart;
	readonly retryDelay?: RetryDelayOptions;
	readonly backoff?: DeliveryBackoff;
	readonly slots?: number;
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

export const DEFAULT_START_DEADLINE_MS = 30_000;
export const DEFAULT_DECLARE_DEADLINE_MS = 30_000;
export const DEFAULT_RETIRE_DEADLINE_MS = 30_000;
export const DEFAULT_STOP_DEADLINE_MS = 30_000;

export interface TopicOptions {
	readonly retention?: Retention;
}

export class Flume {
	readonly namespace: string;
	readonly instanceId: string;
	private readonly broker: Broker;
	private readonly probe: GuardedProbe;
	private readonly clock: Clock;
	private readonly stopDeadlineMs: number;
	private readonly dispatcher: Dispatcher;
	private readonly worker: Worker;
	private readonly declarer: Declarer;
	private readonly declaredTopics: DeclaredTopics;
	private readonly declarationWait: DeclarationWait;
	private readonly entryReread: EntryReread;
	private readonly topics = new Map<string, TopicDeclaration>();
	private readonly subscriptions: Subscription[] = [];
	private drift: readonly TopologyDriftObservation[] = [];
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
		this.stopDeadlineMs = stopDeadlineMs;
		this.declaredTopics = new DeclaredTopics(broker.topology);
		this.dispatcher = new Dispatcher(
			broker,
			this.declaredTopics,
			codec,
			clock,
			random,
			probe,
			{ producer: props.namespace, publishDeadlineMs },
		);
		this.declarer = new Declarer(broker.topology);
		this.worker = new Worker(
			new LossCheckingConsumer(
				broker,
				(subscription) => this.declarer.endingOf(subscription),
				clock,
			),
			codec,
			clock,
			random,
			probe,
			props.onConsumerEnded,
		);
		this.declarationWait = new DeclarationWait({
			clock,
			declarer: this.declarer,
			admit: (subscription) => this.worker.admit(subscription),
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
			drifted: (drift) => this.reportDrift(drift),
		});
		this.entryReread = new EntryReread({
			clock,
			declarer: this.declarer,
			declaration: () => this.declaration(),
			read: (observation) => this.reread(observation),
			failed: (cause) => this.probe.topologyRereadFailed({}, cause),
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

		const { retention = Retention.DEFAULT, ...unsupported } = options;
		refuseUnsupportedOptions(unsupported, "topic", InvalidDeclarationError);

		const topic = new Topic(name);
		if (this.topics.has(topic.key()))
			throw new InvalidDeclarationError({
				field: "topic",
				requirement: `declared once per instance, and ${name} already is`,
			});

		this.topics.set(
			topic.key(),
			new TopicDeclaration({ topic, owner: this.namespace, retention }),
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
			retry = new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
			delivery = DeliveryMode.Competing,
			from,
			retryDelay,
			backoff,
			slots,
			...unsupported
		} = options;
		refuseUnsupportedOptions(unsupported, "subscription");

		const subscription = new Subscription({
			topic: new Topic(topic),
			namespace: this.namespace,
			name,
			handler,
			retry,
			delivery,
			from,
			retryDelay,
			backoff,
			slots,
		});
		const health = this.worker.register(subscription);
		this.subscriptions.push(subscription);
		return health;
	}

	status() {
		return {
			connected: this.broker.connected,
			drift: this.drift,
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
		return this.occupy(
			this.within("start", deadlineMs, signal, (bounded) =>
				this.run(declare, bounded),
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

		return this.occupy(
			this.within("declare", deadlineMs, signal, (bounded) =>
				this.whileConnected(bounded, () =>
					this.declareOnce(reconcile, recreated),
				),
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
			this.within("retire", deadlineMs, signal, (bounded) =>
				this.whileConnected(bounded, () => this.retireOnce(retirements)),
			),
		);
	}

	private refuseUnlessIdle(): void {
		if (this.started) throw new FlumeAlreadyStartedError();
		if (this.running) throw new FlumeBusyError();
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
		const deadline = this.deadline("stop", this.stopDeadlineMs);
		this.stopping.abort(new FlumeStoppedError());

		try {
			await this.running?.catch(() => {});
			this.declarationWait.stop();
			this.entryReread.stop();
			const [worker] = await Promise.allSettled([this.worker.stop()]);
			const [close] = await Promise.allSettled([
				this.broker.close(deadline.signal),
			]);

			if (worker.status === "rejected" && close.status === "rejected")
				throw new StopFailedError({
					worker: worker.reason,
					close: close.reason,
				});
			if (worker.status === "rejected") throw worker.reason;
			if (close.status === "rejected") throw close.reason;
		} finally {
			deadline.cancel();
		}
	}

	private async within(
		operation: DeadlineOperation,
		deadlineMs: number,
		caller: AbortSignal | undefined,
		work: (signal: AbortSignal) => Promise<void>,
	): Promise<void> {
		const deadline = this.deadline(operation, deadlineMs);
		const sources = [deadline.signal, this.stopping.signal];
		if (caller) sources.push(caller);
		const signal = AbortSignal.any(sources);

		try {
			await work(signal);
		} finally {
			deadline.cancel();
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
			else subscriptions.push(this.registered(topic, subscription));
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

	private registered(topicName: string, name: string): Subscription {
		const subscription = this.subscriptions.find(
			(registered) =>
				registered.topic.name === topicName && registered.name === name,
		);
		if (subscription === undefined)
			throw new InvalidDeclarationError({
				field: "recreate",
				requirement: `subscriptions this instance registered, and ${topicName} ${name} is not one`,
			});

		return subscription;
	}

	private async declareOnce(
		reconcile: boolean,
		recreate: Recreation,
	): Promise<void> {
		const outcome = reconcile
			? await this.declarer.reconcile(this.declaration())
			: await this.declarer.declare(this.declaration(), recreate);
		this.reportDrift(outcome.drift);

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

	private reportDrift(drift: readonly TopologyDriftObservation[]): void {
		const unseen = drift.filter((observation) => !this.drifted(observation));

		this.drift = [...this.drift, ...unseen];
		for (const observation of unseen) this.probe.topologyDrift(observation);
	}

	private reread({ drift, unread }: TopologyObservation): void {
		const kept = this.drift.filter((seen) =>
			unread.some(({ source }) => sameSource(seen, source)),
		);
		this.replaceDrift([...drift, ...kept]);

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

	private replaceDrift(drift: readonly TopologyDriftObservation[]): void {
		const unseen = drift.filter((observation) => !this.drifted(observation));

		this.drift = drift;
		for (const observation of unseen) this.probe.topologyDrift(observation);
	}

	private drifted(observation: TopologyDriftObservation): boolean {
		return this.drift.some((seen) => sameDrift(seen, observation));
	}

	private deadline(
		operation: DeadlineOperation,
		deadlineMs: number,
	): { signal: AbortSignal; cancel: CancelTimer } {
		const deadline = new AbortController();
		const cancel = this.clock.after(deadlineMs, () =>
			deadline.abort(new DeadlineExceededError({ operation, deadlineMs })),
		);
		return { signal: deadline.signal, cancel };
	}

	private async run(mode: DeclarationMode, signal: AbortSignal): Promise<void> {
		try {
			await this.broker.connect(signal);
			const { drift, waiting, ended, endedTopics } = await untilAborted(
				mode === "verify"
					? this.declarer.verify(this.declaration())
					: this.declarer.declare(this.declaration()),
				signal,
			);
			this.reportDrift(drift);
			for (const { topic } of endedTopics) this.declaredTopics.forget(topic);

			await this.worker.start({ waiting, ended });
			this.declarationWait.start(waiting);
			this.entryReread.start();
		} catch (failure) {
			await this.closeAfter(failure, signal);
		}
	}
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

function requireTimerDelay(field: string, ms: number): void {
	if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMER_DELAY_MS)
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an integer from 1 through ${MAX_TIMER_DELAY_MS} ms`,
		});
}

function sameSource(
	drift: TopologyDriftObservation,
	source: EntrySource,
): boolean {
	return (
		drift.topic === source.topic &&
		drift.namespace === source.namespace &&
		drift.subscription === source.subscription
	);
}

function sameDrift(
	a: TopologyDriftObservation,
	b: TopologyDriftObservation,
): boolean {
	return (
		a.topic === b.topic &&
		a.namespace === b.namespace &&
		a.subscription === b.subscription &&
		a.field === b.field &&
		a.declared === b.declared &&
		a.actual === b.actual
	);
}
