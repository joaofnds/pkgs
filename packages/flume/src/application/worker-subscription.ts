import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import {
	Consumer,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import {
	ConsumerFailure,
	ConsumerLifetime,
	ConsumerObservation,
	ConsumerOutcome,
	ConsumerState,
} from "../ports/consumer-lifetime";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";

export interface SubscriptionIdentity {
	readonly topic: Topic;
	readonly namespace?: string;
	readonly name: string;
	readonly instanceId?: string;
	readonly delivery: Subscription["delivery"];
}

type SubscriptionOutcome = ConsumerOutcome & SubscriptionIdentity;

export interface SubscriptionHealth extends ConsumerObservation {
	readonly identity: SubscriptionIdentity;
	readonly terminal: Promise<SubscriptionOutcome>;
	observeTerminal(listener: (outcome: SubscriptionOutcome) => void): () => void;
}

export class WorkerSubscription {
	private readonly shutdown = new AbortController();
	readonly signal: AbortSignal = this.shutdown.signal;
	private readonly lifetime = new ConsumerLifetime("registered");
	private preparing?: Promise<PreparedConsumer>;
	private handle?: PreparedConsumer;
	private detach?: () => void;
	private active = false;
	private closing?: Promise<void>;
	private pulling?: Promise<void>;
	readonly observation: SubscriptionHealth;

	constructor(
		readonly sub: Subscription,
		private readonly onFailure: (
			failure: ConsumerFailure,
			source: WorkerSubscription,
			decision?: "stop" | "isolate",
		) => void,
	) {
		const binding = this;
		const identity = Object.freeze({
			topic: sub.topic,
			namespace: sub.namespace,
			name: sub.name,
			...(sub.instanceId !== undefined ? { instanceId: sub.instanceId } : {}),
			delivery: sub.delivery,
		});
		const identify = (outcome: ConsumerOutcome): SubscriptionOutcome =>
			Object.freeze({ ...identity, ...outcome });
		this.observation = Object.freeze({
			identity,
			get state() {
				return binding.state;
			},
			terminal: this.lifetime.terminal.then(identify),
			observeTerminal: (listener: (outcome: SubscriptionOutcome) => void) =>
				this.lifetime.observeTerminal((outcome) => listener(identify(outcome))),
		});
	}

	get state(): ConsumerState {
		const state = this.lifetime.state;
		if (state.status !== "registered") return state;

		if (this.active && this.handle) return this.handle.lifetime.state;

		return this.preparing ? { status: "starting" } : state;
	}

	get dependsOnConnection(): boolean {
		const state = this.state;
		return (
			state.status !== "stopped" &&
			(state.status !== "terminal" || state.scope === "connection")
		);
	}

	get acceptsDelivery(): boolean {
		const { status } = this.state;
		return (
			this.active &&
			(status === "starting" || status === "running" || status === "stalled")
		);
	}

	static endConnection(
		bindings: readonly WorkerSubscription[],
		failure: ConsumerFailure,
	): void {
		ConsumerLifetime.failConnection(
			bindings.map((binding) => binding.lifetime),
			failure.reason,
			failure.cause,
			...recoveryCause(failure),
		);
	}

	async prepare(
		consumer: Consumer,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
		beforeReplacement: (cause: unknown) => "stop" | "isolate" | undefined,
	): Promise<void> {
		let decision: "stop" | "isolate" | undefined;
		this.preparing = Promise.resolve().then(() => {
			signal.throwIfAborted();
			return consumer.prepare(this.sub, deliver, signal, (cause) => {
				decision = beforeReplacement(cause);
				return decision === undefined && !signal.aborted;
			});
		});
		this.handle = await this.preparing;
		this.detach = this.handle.lifetime.observeTerminal((outcome) => {
			this.shutdown.abort();
			if (outcome.status === "terminal") {
				this.reportFailure(outcome, decision);
			} else if (!this.active && !signal.aborted) {
				this.reportFailure({
					status: "terminal",
					scope: "subscription",
					reason: "failed",
					cause: new Error("prepared subscription stopped before activation"),
				});
			} else {
				this.lifetime.stop();
			}
		});
	}

	startPulling(signal: AbortSignal): void {
		const handle = this.handle;
		if (!handle) throw new Error("subscription has not been prepared");

		this.active = true;
		this.pulling = Promise.resolve()
			.then(() => {
				if (!signal.aborted && this.acceptsDelivery) return handle.activate();
			})
			.catch((cause: unknown) => {
				if (signal.aborted || this.lifetime.state.status === "terminal") return;

				this.reportFailure({
					status: "terminal",
					scope: "subscription",
					reason: "failed",
					cause,
				});
			});
	}

	private reportFailure(
		failure: ConsumerFailure,
		decision?: "stop" | "isolate",
	): void {
		this.onFailure(failure, this, decision);
		this.end(failure);
	}

	end(failure: ConsumerFailure): void {
		this.lifetime.fail(
			failure.reason,
			failure.cause,
			failure.scope,
			...recoveryCause(failure),
		);
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;

		const barrier = Promise.withResolvers<void>();
		this.closing = barrier.promise;
		this.shutdown.abort();
		this.lifetime.drain();
		void this.dispose().then(barrier.resolve, barrier.reject);
		return this.closing;
	}

	private async dispose(): Promise<void> {
		try {
			const handle =
				this.handle ?? (await this.preparing?.catch(() => undefined));
			const results = await Promise.allSettled([
				Promise.try(() => this.detach?.()),
				Promise.try(() => handle?.stop()),
				this.pulling,
			]);
			const errors = results.flatMap((r) =>
				r.status === "rejected" ? [r.reason] : [],
			);
			if (errors.length === 1) throw errors[0];

			if (errors.length)
				throw new AggregateError(errors, "subscription shutdown failed");

			this.lifetime.stop();
		} catch (cause) {
			this.lifetime.fail("failed", cause);
			throw new ConsumerStopFailedError({
				topic: this.sub.topic.name,
				subscription: this.sub.name,
				cause,
			});
		}
	}
}

function recoveryCause(failure: ConsumerFailure): [cause?: unknown] {
	return Object.hasOwn(failure, "recoveryCause") ? [failure.recoveryCause] : [];
}
