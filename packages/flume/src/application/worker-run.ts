import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Consumer, DeliveredMessage } from "../ports/consumer";
import { ConsumerBindingError } from "../ports/consumer-binding-error";
import {
	ConsumerFailure,
	ConsumerObservation,
	ConsumerOutcome,
} from "../ports/consumer-lifetime";
import { DuplicateSubscriptionError } from "./duplicate-subscription-error";
import { GuardedProbe } from "./guarded-probe";
import { WorkerAlreadyStartedError } from "./worker-already-started-error";
import { WorkerEndedError } from "./worker-ended-error";
import { WorkerStopFailedError } from "./worker-stop-failed-error";
import {
	SubscriptionHealth,
	SubscriptionIdentity,
	WorkerSubscription,
} from "./worker-subscription";

interface AffectedSubscriptions {
	readonly topic?: Topic;
	readonly subscription?: string;
	readonly namespace?: string;
	readonly affected: readonly SubscriptionIdentity[];
}
export type WorkerFailure = ConsumerFailure & AffectedSubscriptions;
type RecoveryFailure = {
	readonly status: "stalled";
	readonly reason: "exhausted" | "refused";
	readonly cause: unknown;
} & (
	| { readonly scope: "subscription"; readonly recovery: "replace-reader" }
	| { readonly scope: "connection"; readonly recovery: "replace-connection" }
);

export type WorkerOutcome =
	| { readonly status: "stopped" }
	| (WorkerFailure & { readonly cleanupErrors: readonly unknown[] });
export type ConsumerEndPolicy = (
	failure: (ConsumerFailure | RecoveryFailure) & AffectedSubscriptions,
) => "stop" | "isolate" | "revive" | "reconnect" | undefined;

export class WorkerRun {
	private readonly subscriptions = new Map<string, WorkerSubscription>();
	private readonly shutdown = new AbortController();
	private readonly activation = Promise.withResolvers<void>();
	private readonly completion = Promise.withResolvers<WorkerOutcome>();
	readonly ended = this.completion.promise;
	private installation?: Promise<void>;
	private stopping?: Promise<void>;
	private detach?: () => void;
	private detachRecovery?: () => void;
	private observedConnectionEnd?: { cause: unknown };
	private open = false;
	private connection?: ConsumerObservation;
	private failure?: WorkerFailure;
	private installing?: WorkerSubscription;

	constructor(
		private readonly consumer: Consumer,
		private readonly process: (
			sub: Subscription,
			msg: DeliveredMessage,
			signal: AbortSignal,
		) => Promise<void>,
		private readonly probe: GuardedProbe,
		private readonly policy?: ConsumerEndPolicy,
	) {}

	status() {
		return {
			broker: (this.connection ?? this.consumer.lifetime)?.state,
			subscriptions: Array.from(this.subscriptions.values(), (binding) => ({
				...binding.observation.identity,
				state: binding.state,
			})),
		};
	}

	register(sub: Subscription): SubscriptionHealth {
		if (this.installation || this.stopping)
			throw new WorkerAlreadyStartedError();

		if (sub.topic.parking !== undefined)
			throw new InvalidFlumeConfigurationError(
				"subscription.topic",
				"a live topic",
			);

		if (this.subscriptions.has(sub.key()))
			throw new DuplicateSubscriptionError(sub.topic.name, sub.name);

		const binding = new WorkerSubscription(sub, (failure, source, decision) =>
			this.failed(failure, source, decision),
		);
		this.subscriptions.set(sub.key(), binding);
		return binding.observation;
	}

	async start(): Promise<void> {
		if (this.installation || this.stopping)
			throw new WorkerAlreadyStartedError();

		this.installation = Promise.resolve().then(() => this.install());
		try {
			await this.installation;
		} catch (cause) {
			if (!this.stopping) {
				const state = this.installing?.state;
				const failure: ConsumerFailure =
					state?.status === "terminal"
						? state
						: {
								status: "terminal",
								scope: "subscription",
								reason:
									cause instanceof ConsumerBindingError
										? cause.reason
										: "failed",
								cause:
									cause instanceof ConsumerBindingError ? cause.cause : cause,
							};
				this.installing?.end(failure);
				this.failure = this.describe(failure, this.installing);
				this.probe.consumerEnded(failure, this.installing?.sub);
			}
			try {
				await this.stop();
			} catch (cleanup) {
				throw new AggregateError(
					[cause, cleanup],
					"worker startup and rollback failed",
					{ cause },
				);
			}
			throw cause;
		}
	}

	private async install(): Promise<void> {
		const signal = this.shutdown.signal;
		signal.throwIfAborted();
		this.connection = this.consumer.lifetime;
		if (this.policy)
			this.detachRecovery = this.consumer.observeConnectionRecovery?.(
				(cause, reason) => {
					this.observedConnectionEnd = { cause };
					const decision = this.decide(
						this.describe({
							status: "stalled",
							scope: "connection",
							reason,
							recovery: "replace-connection",
							cause,
						}),
					);
					return decision === "reconnect" || decision === "stop"
						? decision
						: undefined;
				},
			);
		this.detach = this.connection?.observeTerminal((outcome) =>
			this.brokerEnded(outcome),
		);
		for (const binding of this.subscriptions.values()) {
			signal.throwIfAborted();
			this.installing = binding;
			await binding.prepare(
				this.consumer,
				async (msg) => {
					if (!this.open) await this.activation.promise;
					if (this.open && binding.acceptsDelivery)
						await this.process(binding.sub, msg, binding.signal);
				},
				signal,
				(cause) => {
					const decision = this.decide(
						this.describe(
							{
								status: "stalled",
								scope: "subscription",
								reason: "exhausted",
								recovery: "replace-reader",
								cause,
							},
							binding,
						),
					);
					return decision === "stop" || decision === "isolate"
						? decision
						: undefined;
				},
			);
		}
		signal.throwIfAborted();
		this.installing = undefined;
		this.open = true;
		this.activation.resolve();
		for (const binding of this.subscriptions.values()) {
			binding.startPulling(signal);
		}
	}

	private brokerEnded(outcome: ConsumerOutcome): void {
		if (outcome.status === "terminal") this.failed(outcome);
		else void this.stop().catch(() => {});
	}

	private describe<T extends ConsumerFailure | RecoveryFailure>(
		failure: T,
		binding?: WorkerSubscription,
	): T & AffectedSubscriptions {
		const sub = binding?.sub;
		const affected = binding
			? [binding.observation.identity]
			: Array.from(this.subscriptions.values())
					.filter((entry) => entry.dependsOnConnection)
					.map((entry) => entry.observation.identity);
		return Object.freeze({
			...failure,
			topic: sub?.topic,
			subscription: sub?.name,
			namespace: sub?.namespace,
			affected: Object.freeze(affected),
		});
	}

	private failed(
		failure: ConsumerFailure,
		binding?: WorkerSubscription,
		decision?: "stop" | "isolate",
	): void {
		if (this.stopping || this.failure) return;

		const shared = failure.scope === "connection";
		if (shared && binding && this.connection) return;

		const canIsolate = this.open && !shared;
		const outcome = this.describe(failure, shared ? undefined : binding);
		if (shared) {
			this.failure = outcome;
			const affected = Array.from(this.subscriptions.values()).filter(
				(entry) => entry.dependsOnConnection,
			);
			WorkerSubscription.endConnection(affected, failure);
			for (const entry of affected)
				this.probe.consumerEnded(outcome, entry.sub);
		} else this.probe.consumerEnded(outcome, binding?.sub);
		const alreadyObserved =
			shared &&
			this.observedConnectionEnd &&
			Object.hasOwn(outcome, "recoveryCause") &&
			Object.is(this.observedConnectionEnd.cause, outcome.recoveryCause);
		const action =
			decision ?? (alreadyObserved ? "stop" : this.decide(outcome));
		if (canIsolate && action !== "stop") {
			void binding?.close().catch(() => {});
			return;
		}

		this.failure ??= outcome;
		void this.stop().catch(() => {});
	}

	private decide(
		outcome: Parameters<ConsumerEndPolicy>[0],
	): ReturnType<ConsumerEndPolicy> {
		try {
			const action: unknown = this.policy?.(outcome);
			if (outcome.status === "stalled") {
				if (action === "revive" && outcome.recovery === "replace-reader")
					return action;
				if (action === "reconnect" && outcome.recovery === "replace-connection")
					return action;
			}
			if (
				action === "stop" ||
				(action === "isolate" && outcome.scope === "subscription") ||
				action === undefined
			)
				return action;

			this.probe.policyFailed(
				new TypeError(
					"onConsumerEnded must return a synchronous action allowed for this failure",
				),
			);
			void Promise.resolve(action).catch(() => {});
		} catch (cause) {
			this.probe.policyFailed(cause);
		}
	}

	stop(): Promise<void> {
		if (this.stopping) return this.stopping;

		const brokerState = this.connection?.state;
		if (!this.failure && brokerState?.status === "terminal") {
			this.failed(brokerState);
			if (this.stopping) return this.stopping;
		}
		const barrier = Promise.withResolvers<void>();
		this.stopping = barrier.promise;
		this.open = false;
		this.shutdown.abort(this.failure && new WorkerEndedError(this.failure));
		this.activation.resolve();
		void this.close().then(barrier.resolve, barrier.reject);
		return this.stopping;
	}

	private async close(): Promise<void> {
		const results = await Promise.allSettled([
			...Array.from(this.subscriptions.values(), (binding) => binding.close()),
			Promise.try(() => this.detach?.()),
			Promise.try(() => this.detachRecovery?.()),
		]);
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
