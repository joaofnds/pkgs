import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { rejections } from "../mechanism/rejections";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Consumer, DeliveredMessage } from "../ports/consumer";
import { ConsumerFailure } from "../ports/consumer-observation";
import { Probe } from "../ports/probe";
import { Random } from "../ports/random";
import { LostResource } from "../ports/retention-sweep";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";
import { AttemptServices } from "./attempt-services";
import { DuplicateSubscriptionError } from "./duplicate-subscription-error";
import { GoverningTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";
import { RecordedSettings } from "./recorded-settings";
import { ServerClock } from "./server-clock";
import { StartPlan, StartSignals } from "./start-plan";
import { endedBy, failedBy, lostWith } from "./terminal-failure";
import { TopologyEnd } from "./topology-end";
import { WorkerAlreadyStartedError } from "./worker-already-started-error";
import { WorkerAttempt } from "./worker-attempt";
import { WorkerEndedError } from "./worker-ended-error";
import { WorkerFailure, WorkerOutcome } from "./worker-outcome";
import { WorkerRollbackFailedError } from "./worker-rollback-failed-error";
import { WorkerStopFailedError } from "./worker-stop-failed-error";
import { SubscriptionHealth, WorkerSubscription } from "./worker-subscription";

export interface WorkerOptions {
	readonly consumer: Consumer;
	readonly codec: Codec;
	readonly clock: Clock;
	readonly serverClock: ServerClock;
	readonly random: Random;
	readonly probe: Probe;
	readonly lost: (sub: Subscription, resource: LostResource) => void;
}

/** Runs the handlers of an instance's subscriptions, from their joint start to their joint stop. */
export class Worker {
	private readonly consumer: Consumer;
	private readonly services: AttemptServices;
	private readonly probe: GuardedProbe;
	private readonly lost: WorkerOptions["lost"];
	private readonly subscriptions = new Map<string, WorkerSubscription>();
	private readonly shutdown = new AbortController();
	private readonly cut = new AbortController();
	private readonly activation = Promise.withResolvers<void>();
	private readonly completion = Promise.withResolvers<WorkerOutcome>();
	readonly ended = this.completion.promise;
	private installation?: Promise<void>;
	private stopping?: Promise<void>;
	private open = false;
	private failure?: WorkerFailure;

	constructor({
		consumer,
		codec,
		clock,
		serverClock,
		random,
		probe,
		lost,
	}: WorkerOptions) {
		this.consumer = consumer;
		this.probe = new GuardedProbe(probe);
		this.lost = lost;
		this.services = {
			codec,
			clock,
			serverClock,
			random,
			probe: this.probe,
		};
	}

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
		this.requireUnused();

		if (this.subscriptions.has(sub.key()))
			throw new DuplicateSubscriptionError({
				topic: sub.topic.name,
				namespace: sub.namespace,
				subscription: sub.name,
			});

		const binding = new WorkerSubscription(sub, {
			failed: (failure) => this.failed(binding, failure),
			readFailed: (cause) => this.probe.readFailed(sub, cause),
			sweepFailed: (cause) => this.probe.sweepFailed(sub.topic, cause),
		});

		this.subscriptions.set(sub.key(), binding);

		return binding.observation;
	}

	async start(
		plan: StartPlan,
		{ cutoff, deadline }: StartSignals,
	): Promise<void> {
		this.requireUnused();

		this.installation = Promise.resolve().then(() =>
			this.install(plan, cutoff),
		);

		try {
			await this.installation;
		} catch (failure) {
			await this.rollBack(failure, deadline);

			throw failure;
		}
	}

	/** Starts a subscription the start left waiting, now that the record holds its settings. */
	async admit(sub: Subscription, recorded: RecordedSettings): Promise<void> {
		const binding = this.liveBinding(sub);
		if (!binding) return;

		const { signal } = this.shutdown;

		try {
			await this.prepare(binding, recorded, signal);
		} catch (cause) {
			if (!signal.aborted) binding.reportFailure(failedBy(cause));

			return;
		}

		binding.startPulling(signal);
	}

	govern(recorded: RecordedSettings): void {
		for (const binding of this.subscriptions.values()) binding.govern(recorded);
	}

	waits(sub: Subscription): boolean {
		return this.liveBinding(sub)?.state.status === "starting";
	}

	end(end: TopologyEnd): void {
		this.liveBinding(end.subscription)?.reportFailure(endedBy(end));
	}

	refuse(
		sub: Subscription,
		cause: InvalidDeclarationError | TopologyReadRefusedError,
	): void {
		this.liveBinding(sub)?.reportFailure({
			status: "terminal",
			reason: "refused",
			cause,
		});
	}

	stop(cutoff: AbortSignal): Promise<void> {
		if (this.stopping) return this.stopping;

		const barrier = Promise.withResolvers<void>();

		this.stopping = barrier.promise;
		this.open = false;
		this.cutAt(cutoff);
		this.shutdown.abort(this.failure && new WorkerEndedError(this.failure));
		this.activation.resolve();
		void this.close().then(barrier.resolve, barrier.reject);

		return this.stopping;
	}

	private requireUnused(): void {
		if (this.installation || this.stopping)
			throw new WorkerAlreadyStartedError();
	}

	private liveBinding(sub: Subscription): WorkerSubscription | undefined {
		if (!this.open) return undefined;

		const binding = this.subscriptions.get(sub.key());
		if (binding?.state.status === "terminal") return undefined;

		return binding;
	}

	private async install(plan: StartPlan, cutoff: AbortSignal): Promise<void> {
		const signal = AbortSignal.any([this.shutdown.signal, cutoff]);
		const installed = this.installedBy(plan);

		for (const binding of installed) {
			try {
				await this.prepare(binding, plan, signal);
			} catch (cause) {
				if (!signal.aborted) binding.reportFailure(failedBy(cause));

				throw cause;
			}
		}
		signal.throwIfAborted();

		this.open = true;
		this.activation.resolve();
		for (const end of plan.ended) this.end(end);
		for (const binding of installed) binding.startPulling(this.shutdown.signal);
	}

	private installedBy({ waiting, ended }: StartPlan): WorkerSubscription[] {
		const held = new Set([
			...waiting.map((sub) => sub.key()),
			...ended.map(({ subscription }) => subscription.key()),
		]);

		return [...this.subscriptions.values()].filter(
			({ sub }) => !held.has(sub.key()),
		);
	}

	private prepare(
		binding: WorkerSubscription,
		recorded: RecordedSettings,
		signal: AbortSignal,
	): Promise<void> {
		const terms = new GoverningTerms(binding.sub, recorded);

		return binding.prepare(
			this.consumer,
			terms,
			(msg) => this.deliver(binding, terms, msg),
			signal,
		);
	}

	private async deliver(
		binding: WorkerSubscription,
		terms: GoverningTerms,
		msg: DeliveredMessage,
	): Promise<void> {
		if (!this.open) await this.activation.promise;

		if (!binding.acceptsDelivery) return this.handBackUnrun(binding.sub, msg);

		return binding.runUnlessRunning(msg, (lastCopy) =>
			new WorkerAttempt(
				{
					sub: binding.sub,
					terms,
					msg,
					lastCopy,
					signal: binding.signal,
					cutoff: this.cut.signal,
					dropped: () => binding.countDropped(),
				},
				this.services,
			).process(),
		);
	}

	/** Releases a delivery that arrives once the subscription takes no more to the instances still running, which would otherwise wait out its lease. No other instance reads a broadcast delivery. */
	private async handBackUnrun(
		sub: Subscription,
		msg: DeliveredMessage,
	): Promise<void> {
		if (sub.delivery === DeliveryMode.Broadcast) return;

		try {
			await msg.nack();
		} catch (cause) {
			this.probe.delivery({ sub, msg }).settlementFailed(cause, "nack");
		}
	}

	private failed(binding: WorkerSubscription, failure: ConsumerFailure): void {
		if (this.stopping) return;

		const { sub } = binding;

		this.probe.subscriptionEnded(sub, failure);
		if (failure.reason === "lost")
			for (const resource of lostWith(failure)) this.lost(sub, resource);

		if (this.open) {
			void Promise.allSettled([binding.close()]);
			return;
		}

		this.failure = Object.freeze({
			...failure,
			topic: sub.topic,
			subscription: sub.name,
			namespace: sub.namespace,
		});
		void Promise.allSettled([this.stop(AbortSignal.abort())]);
	}

	private async rollBack(
		failure: unknown,
		deadline: AbortSignal,
	): Promise<void> {
		try {
			await untilAborted(this.stop(AbortSignal.abort()), deadline);
		} catch (rollback) {
			throw new WorkerRollbackFailedError({ failure, rollback });
		}
	}

	private cutAt(cutoff: AbortSignal): void {
		const cut = () => this.cut.abort(cutoff.reason);

		if (cutoff.aborted) cut();
		else cutoff.addEventListener("abort", cut, { once: true });
	}

	private async close(): Promise<void> {
		const closed = await Promise.allSettled(
			Array.from(this.subscriptions.values(), (binding) => binding.close()),
		);
		await Promise.allSettled([this.installation]);

		const cleanupErrors = Object.freeze(rejections(closed));
		const outcome: WorkerOutcome = this.failure
			? { ...this.failure, cleanupErrors }
			: { status: "stopped", cleanupErrors };

		this.completion.resolve(Object.freeze(outcome));
		if (cleanupErrors.length > 0)
			throw new WorkerStopFailedError(cleanupErrors);
	}
}
