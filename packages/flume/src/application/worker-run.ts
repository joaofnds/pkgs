import { defaultDeduplicationWindow } from "../domain/deduplication-window";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { DEFAULT_RETENTION_AGE_MS } from "../domain/retention";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topology-entry";
import { Consumer, DeliveredMessage } from "../ports/consumer";
import { ConsumerBindingError } from "../ports/consumer-binding-error";
import { ConsumerFailure } from "../ports/consumer-observation";
import { ParkingLostError } from "../ports/parking-lost-error";
import { LostResource, LostResources } from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { DuplicateSubscriptionError } from "./duplicate-subscription-error";
import { GoverningTerms, SubscriptionTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";
import { SubscriptionEnding, TopologyEnd } from "./topology-end";
import { WorkerAlreadyStartedError } from "./worker-already-started-error";
import { WorkerEndedError } from "./worker-ended-error";
import { WorkerRollbackFailedError } from "./worker-rollback-failed-error";
import { WorkerStopFailedError } from "./worker-stop-failed-error";
import { SubscriptionHealth, WorkerSubscription } from "./worker-subscription";

interface FailedSubscription {
	readonly topic?: Topic;
	readonly subscription?: string;
	readonly namespace?: string;
}
export type WorkerFailure = ConsumerFailure & FailedSubscription;

export type WorkerOutcome =
	| { readonly status: "stopped" }
	| (WorkerFailure & { readonly cleanupErrors: readonly unknown[] });

/** A worker started with no plan reads no record, so it keeps what it acknowledged, which a topic of either strategy allows. */
const UNRECORDED_SETTINGS: TopicSettings = {
	strategy: "window",
	maxAgeMs: DEFAULT_RETENTION_AGE_MS,
	deduplicationWindowMs: defaultDeduplicationWindow(DEFAULT_RETENTION_AGE_MS),
};

export interface StartPlan {
	readonly waiting: readonly Subscription[];
	readonly ended: readonly TopologyEnd[];
	readonly terms: ReadonlyMap<string, SubscriptionTerms>;
	readonly retentions: ReadonlyMap<string, TopicSettings>;
}
export type ConsumerEndPolicy = (
	failure: WorkerFailure,
) => "stop" | "isolate" | undefined;

export class WorkerRun {
	private readonly subscriptions = new Map<string, WorkerSubscription>();
	private readonly governing = new Map<string, GoverningTerms>();
	private readonly shutdown = new AbortController();
	private readonly activation = Promise.withResolvers<void>();
	private readonly completion = Promise.withResolvers<WorkerOutcome>();
	readonly ended = this.completion.promise;
	private installation?: Promise<void>;
	private stopping?: Promise<void>;
	private open = false;
	private failure?: WorkerFailure;
	private installing?: WorkerSubscription;

	constructor(
		private readonly consumer: Consumer,
		private readonly process: (
			sub: Subscription,
			terms: GoverningTerms,
			msg: DeliveredMessage,
			signal: AbortSignal,
			dropped: () => void,
		) => Promise<void>,
		private readonly probe: GuardedProbe,
		private readonly lost: (sub: Subscription, resource: LostResource) => void,
		private readonly policy?: ConsumerEndPolicy,
	) {}

	status() {
		return {
			subscriptions: Array.from(this.subscriptions.values(), (binding) => ({
				...binding.observation.identity,
				state: binding.state,
				dropped: binding.dropped,
			})),
		};
	}

	register(sub: Subscription): SubscriptionHealth {
		if (this.installation || this.stopping)
			throw new WorkerAlreadyStartedError();

		if (this.subscriptions.has(sub.key()))
			throw new DuplicateSubscriptionError({
				topic: sub.topic.name,
				namespace: sub.namespace,
				subscription: sub.name,
			});

		const binding = new WorkerSubscription(
			sub,
			(failure, source) => this.failed(failure, source),
			(cause) => this.probe.readFailed(sub, cause),
			(cause) => this.probe.sweepFailed(sub.topic, cause),
		);
		this.subscriptions.set(sub.key(), binding);
		return binding.observation;
	}

	async start(
		plan: StartPlan = this.ownPlan(),
		signal: AbortSignal = new AbortController().signal,
	): Promise<void> {
		if (this.installation || this.stopping)
			throw new WorkerAlreadyStartedError();

		const deferred = new Set(plan.waiting.map((sub) => sub.key()));
		const ended = new Map(
			plan.ended.map((end) => [end.subscription.key(), endingOf(end)]),
		);
		this.installation = Promise.resolve().then(() =>
			this.install(deferred, ended, plan, signal),
		);
		try {
			await this.installation;
		} catch (cause) {
			if (!this.stopping && !signal.aborted) {
				const state = this.installing?.state;
				const failure: ConsumerFailure =
					state?.status === "terminal" ? state : bindingFailure(cause);
				this.installing?.end(failure);
				this.failure = this.describe(failure, this.installing);
				this.probe.consumerEnded(failure, this.installing?.sub);
			}
			try {
				await this.stop();
			} catch (cleanup) {
				throw new WorkerRollbackFailedError({
					failure: cause,
					rollback: cleanup,
				});
			}
			throw cause;
		}
	}

	private async install(
		deferred: ReadonlySet<string>,
		endings: ReadonlyMap<string, SubscriptionEnding>,
		recorded: Pick<StartPlan, "terms" | "retentions">,
		start: AbortSignal,
	): Promise<void> {
		const signal = AbortSignal.any([this.shutdown.signal, start]);
		signal.throwIfAborted();
		const installed: WorkerSubscription[] = [];
		const ended: [WorkerSubscription, SubscriptionEnding][] = [];
		for (const binding of this.subscriptions.values()) {
			signal.throwIfAborted();
			if (deferred.has(binding.sub.key())) {
				binding.wait();
				continue;
			}

			const ending = endings.get(binding.sub.key());
			if (ending) {
				ended.push([binding, ending]);
				continue;
			}

			installed.push(binding);
			this.installing = binding;
			const governing = this.governingTerms(recorded, binding.sub);
			await binding.prepare(
				this.consumer,
				governing,
				this.deliverTo(binding, governing),
				signal,
			);
		}
		signal.throwIfAborted();
		this.installing = undefined;
		this.open = true;
		this.activation.resolve();
		for (const [binding, ending] of ended)
			binding.reportFailure(topologyFailure(ending));
		for (const binding of installed) binding.startPulling(this.shutdown.signal);
	}

	async admit(
		sub: Subscription,
		recorded: Pick<StartPlan, "terms" | "retentions">,
	): Promise<void> {
		const binding = this.openBinding(sub);
		if (!binding) return;

		const signal = this.shutdown.signal;
		try {
			const governing = this.governingTerms(recorded, sub);
			await binding.prepare(
				this.consumer,
				governing,
				this.deliverTo(binding, governing),
				signal,
			);
		} catch (cause) {
			if (!signal.aborted) binding.reportFailure(bindingFailure(cause));
			return;
		}

		binding.startPulling(signal);
	}

	end(end: TopologyEnd): void {
		const binding = this.openBinding(end.subscription);
		if (!binding) return;

		binding.reportFailure(topologyFailure(endingOf(end)));
	}

	refuse(
		sub: Subscription,
		cause: InvalidDeclarationError | TopologyReadRefusedError,
	): void {
		const binding = this.openBinding(sub);
		if (!binding) return;

		binding.reportFailure({ status: "terminal", reason: "refused", cause });
	}

	private openBinding(sub: Subscription): WorkerSubscription | undefined {
		if (!this.open) return undefined;

		return this.subscriptions.get(sub.key());
	}

	private deliverTo(
		binding: WorkerSubscription,
		governing: GoverningTerms,
	): (msg: DeliveredMessage) => Promise<void> {
		return async (msg) => {
			if (!this.open) await this.activation.promise;
			if (this.open && binding.acceptsDelivery)
				await binding.runUnlessRunning(msg, () =>
					this.process(binding.sub, governing, msg, binding.signal, () =>
						binding.countDropped(),
					),
				);
		};
	}

	governTerms(terms: ReadonlyMap<string, SubscriptionTerms>): void {
		for (const [key, recorded] of terms)
			this.governing.get(key)?.govern(recorded);
	}

	private governingTerms(
		{ terms, retentions }: Pick<StartPlan, "terms" | "retentions">,
		sub: Subscription,
	): GoverningTerms {
		const recorded = terms.get(sub.key());
		if (recorded === undefined)
			throw new Error(`the start plan holds no terms for ${sub.key()}`);
		const retention = retentions.get(sub.topic.key());
		if (retention === undefined)
			throw new Error(
				`the start plan holds no retention for ${sub.topic.key()}`,
			);

		const governing =
			this.governing.get(sub.key()) ??
			new GoverningTerms(recorded, retention.strategy === "untilAcknowledged");
		governing.govern(recorded);
		this.governing.set(sub.key(), governing);
		return governing;
	}

	private ownPlan(): StartPlan {
		const subscriptions = Array.from(
			this.subscriptions.values(),
			(binding) => binding.sub,
		);
		return {
			waiting: [],
			ended: [],
			terms: new Map(
				subscriptions.map((sub) => [
					sub.key(),
					{ leaseMs: sub.leaseMs, maxAttempts: sub.retry.maxAttempts },
				]),
			),
			retentions: new Map(
				subscriptions.map((sub) => [sub.topic.key(), UNRECORDED_SETTINGS]),
			),
		};
	}

	private describe(
		failure: ConsumerFailure,
		binding?: WorkerSubscription,
	): WorkerFailure {
		const sub = binding?.sub;
		return Object.freeze({
			...failure,
			topic: sub?.topic,
			subscription: sub?.name,
			namespace: sub?.namespace,
		});
	}

	private failed(failure: ConsumerFailure, binding?: WorkerSubscription): void {
		if (this.stopping || this.failure) return;

		const outcome = this.describe(failure, binding);
		this.probe.consumerEnded(outcome, binding?.sub);
		if (binding && outcome.reason === "lost")
			for (const resource of lostWith(outcome.cause))
				this.lost(binding.sub, resource);
		const action = this.decide(outcome);
		if (this.open && action !== "stop") {
			void binding?.close().catch(() => {});
			return;
		}

		this.failure ??= outcome;
		void this.stop().catch(() => {});
	}

	private decide(outcome: WorkerFailure): ReturnType<ConsumerEndPolicy> {
		try {
			const action: unknown = this.policy?.(outcome);
			if (action === "stop" || action === "isolate" || action === undefined)
				return action;

			this.probe.policyFailed(
				new TypeError(
					'onConsumerEnded must return "stop", "isolate" or nothing, synchronously',
				),
			);
			void Promise.resolve(action).catch(() => {});
		} catch (cause) {
			this.probe.policyFailed(cause);
		}
	}

	stop(): Promise<void> {
		if (this.stopping) return this.stopping;

		const barrier = Promise.withResolvers<void>();
		this.stopping = barrier.promise;
		this.open = false;
		this.shutdown.abort(this.failure && new WorkerEndedError(this.failure));
		this.activation.resolve();
		void this.close().then(barrier.resolve, barrier.reject);
		return this.stopping;
	}

	private async close(): Promise<void> {
		const results = await Promise.allSettled(
			Array.from(this.subscriptions.values(), (binding) => binding.close()),
		);
		await this.installation?.catch(() => {});
		const failures = results.flatMap((r) =>
			r.status === "rejected" ? [r.reason] : [],
		);
		this.completion.resolve(
			this.failure
				? Object.freeze({
						...this.failure,
						cleanupErrors: Object.freeze(failures),
					})
				: { status: "stopped" },
		);
		if (failures.length) throw new WorkerStopFailedError(failures);
	}
}

function topologyFailure(ending: SubscriptionEnding): ConsumerFailure {
	if (ending.reason === "lost")
		return {
			status: "terminal",
			reason: ending.reason,
			cause: lostError(ending.lost),
		};

	return { status: "terminal", reason: ending.reason };
}

function lostError(lost: LostResources): TopologyLostError {
	if (lost.length === 1 && lost[0] === "parking") return new ParkingLostError();

	return new TopologyLostError(undefined, lost);
}

function lostWith(cause: unknown): LostResources {
	if (cause instanceof TopologyLostError) return cause.lost;

	return ["messages"];
}

function endingOf(end: TopologyEnd): SubscriptionEnding {
	if (end.reason === "lost") return { reason: end.reason, lost: end.lost };

	return { reason: end.reason };
}

function bindingFailure(cause: unknown): ConsumerFailure {
	if (cause instanceof ConsumerBindingError)
		return { status: "terminal", reason: cause.reason, cause: cause.cause };

	return { status: "terminal", reason: "failed", cause };
}
