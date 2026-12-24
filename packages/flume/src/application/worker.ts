import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { rejections } from "../mechanism/rejections";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { Codec } from "../ports/codec";
import { Consumer, DeliveredMessage } from "../ports/consumer";
import { ConsumerFailure } from "../ports/consumer-observation";
import { Random } from "../ports/random";
import { PermissionRefusal } from "../ports/refused-permission";
import { LostResource } from "../ports/retention-sweep";
import { RollbackFailedError } from "../ports/rollback-failed-error";
import { AttemptServices } from "./attempt-services";
import { DuplicateSubscriptionError } from "./duplicate-subscription-error";
import { subscriptionSource } from "./entry-source";
import { GoverningTerms } from "./governing-terms";
import { GuardedProbe } from "./guarded-probe";
import { GoverningSettings, RecordedSettings } from "./recorded-settings";
import { ServerClock } from "./server-clock";
import { StartPlan, StartSignals } from "./start-plan";
import { endedBy, failedBy, resourcesLostBy } from "./terminal-failure";
import { TopologyEnd } from "./topology-end";
import { WorkerAlreadyStartedError } from "./worker-already-started-error";
import { WorkerAttempt } from "./worker-attempt";
import { WorkerEndedError } from "./worker-ended-error";
import { WorkerFailure, WorkerOutcome } from "./worker-outcome";
import { WorkerStopFailedError } from "./worker-stop-failed-error";
import {
	StartPulling,
	SubscriptionHealth,
	WorkerSubscription,
} from "./worker-subscription";

export interface WorkerOptions {
	readonly consumer: Consumer;
	readonly codec: Codec;
	readonly clock: Clock;
	readonly serverClock: ServerClock;
	readonly random: Random;
	readonly probe: GuardedProbe;
	readonly lost: (sub: Subscription, resource: LostResource) => void;
}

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

	constructor({ consumer, lost, ...services }: WorkerOptions) {
		this.consumer = consumer;
		this.probe = services.probe;
		this.lost = lost;
		this.services = services;
	}

	status() {
		return {
			subscriptions: Array.from(this.subscriptions.values(), (workerSub) => ({
				...workerSub.observation.identity,
				state: workerSub.state,
				dropped: workerSub.dropped,
			})),
		};
	}

	register(sub: Subscription): SubscriptionHealth {
		this.requireUnused();

		if (this.subscriptions.has(sub.key()))
			throw new DuplicateSubscriptionError(subscriptionSource(sub));

		const workerSub = new WorkerSubscription(sub, {
			failed: (failure) => this.failed(workerSub, failure),
			readFailed: (cause) => this.probe.readFailed(sub, cause),
			sweepFailed: (cause) => this.probe.sweepFailed(sub.topic, cause),
		});

		this.subscriptions.set(sub.key(), workerSub);

		return workerSub.observation;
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

	async admit(sub: Subscription, settings: GoverningSettings): Promise<void> {
		const workerSub = this.live(sub);
		if (!workerSub) return;

		const { signal } = this.shutdown;

		try {
			const startPulling = await this.prepare(workerSub, settings, signal);

			startPulling(signal);
		} catch (cause) {
			if (!signal.aborted) workerSub.reportFailure(failedBy(cause));
		}
	}

	govern(recorded: RecordedSettings): void {
		for (const workerSub of this.subscriptions.values())
			workerSub.govern(recorded);
	}

	waits(sub: Subscription): boolean {
		return this.live(sub)?.state.status === "starting";
	}

	end(end: TopologyEnd): void {
		this.live(end.subscription)?.reportFailure(endedBy(end));
	}

	refuse(
		sub: Subscription,
		cause: InvalidDeclarationError | PermissionRefusal,
	): void {
		this.live(sub)?.reportFailure({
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
		this.abortShutdown();
		this.activation.resolve();

		void this.close().then(barrier.resolve, barrier.reject);

		return this.stopping;
	}

	private abortShutdown(): void {
		if (this.failure === undefined) this.shutdown.abort();
		else this.shutdown.abort(new WorkerEndedError(this.failure));
	}

	private requireUnused(): void {
		if (this.installation || this.stopping)
			throw new WorkerAlreadyStartedError();
	}

	private live(sub: Subscription): WorkerSubscription | undefined {
		if (!this.open) return undefined;

		const workerSub = this.subscriptions.get(sub.key());
		if (workerSub?.state.status === "terminal") return undefined;

		return workerSub;
	}

	private async install(plan: StartPlan, cutoff: AbortSignal): Promise<void> {
		const signal = AbortSignal.any([this.shutdown.signal, cutoff]);
		const starts: StartPulling[] = [];

		for (const workerSub of this.subscriptions.values()) {
			const settings = plan.ready.get(workerSub.sub.key());
			if (settings === undefined) continue;

			try {
				starts.push(await this.prepare(workerSub, settings, signal));
			} catch (cause) {
				if (!signal.aborted) workerSub.reportFailure(failedBy(cause));

				throw cause;
			}
		}

		signal.throwIfAborted();

		this.open = true;
		this.activation.resolve();

		for (const end of plan.ended) this.end(end);

		for (const startPulling of starts) startPulling(this.shutdown.signal);
	}

	private prepare(
		workerSub: WorkerSubscription,
		settings: GoverningSettings,
		signal: AbortSignal,
	): Promise<StartPulling> {
		const terms = new GoverningTerms(workerSub.sub, settings);

		return workerSub.prepare(
			this.consumer,
			terms,
			(msg) => this.deliver(workerSub, terms, msg),
			signal,
		);
	}

	private async deliver(
		workerSub: WorkerSubscription,
		terms: GoverningTerms,
		msg: DeliveredMessage,
	): Promise<void> {
		if (!this.open) await this.activation.promise;

		if (!workerSub.acceptsDelivery) return this.handBackUnrun(workerSub, msg);

		return workerSub.run(msg, (lastCopy) =>
			new WorkerAttempt(
				{
					sub: workerSub.sub,
					identity: workerSub.observation.identity,
					terms,
					msg,
					lastCopy,
					signal: workerSub.signal,
					cutoff: this.cut.signal,
					dropped: () => workerSub.countDropped(),
				},
				this.services,
			).process(),
		);
	}

	private async handBackUnrun(
		{ sub, observation: { identity } }: WorkerSubscription,
		msg: DeliveredMessage,
	): Promise<void> {
		if (sub.delivery === DeliveryMode.Broadcast) return;

		try {
			await msg.nack(0);
		} catch (cause) {
			this.probe.delivery({ identity, msg }).handBackFailed(cause);
		}
	}

	private failed(
		workerSub: WorkerSubscription,
		failure: ConsumerFailure,
	): void {
		if (this.stopping) return;

		const { sub, observation } = workerSub;

		this.probe.subscriptionEnded(sub, failure);

		if (failure.reason === "lost")
			for (const resource of resourcesLostBy(failure)) this.lost(sub, resource);

		if (this.open) {
			void Promise.allSettled([workerSub.close()]);
			return;
		}

		this.failure = Object.freeze({ ...failure, ...observation.identity });

		void Promise.allSettled([this.stop(AbortSignal.abort())]);
	}

	private async rollBack(
		failure: unknown,
		deadline: AbortSignal,
	): Promise<void> {
		try {
			await untilAborted(this.stop(AbortSignal.abort()), deadline);
		} catch (rollback) {
			throw new RollbackFailedError({ failure, rollback });
		}
	}

	private cutAt(cutoff: AbortSignal): void {
		const cut = () => this.cut.abort(cutoff.reason);

		if (cutoff.aborted) cut();
		else cutoff.addEventListener("abort", cut, { once: true });
	}

	private async close(): Promise<void> {
		const closed = await Promise.allSettled(
			Array.from(this.subscriptions.values(), (workerSub) => workerSub.close()),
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
