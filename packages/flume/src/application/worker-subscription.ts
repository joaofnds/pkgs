import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { InFlightWork } from "../mechanism/in-flight-work";
import {
	Consumer,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import {
	ConsumerFailure,
	ConsumerOutcome,
} from "../ports/consumer-observation";
import { SubscriptionObservation } from "../ports/probe";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { GoverningTerms } from "./governing-terms";
import { Attempt, LastCopies } from "./last-copies";
import { observeSubscription } from "./observe-subscription";
import { RecordedSettings } from "./recorded-settings";
import { SubscriptionEndedError } from "./subscription-ended-error";
import { SubscriptionState, SubscriptionWaiting } from "./subscription-wait";
import { failureCausedBy } from "./terminal-failure";

type ObservedOutcome = ConsumerOutcome & SubscriptionObservation;

export interface SubscriptionHealth {
	readonly identity: SubscriptionObservation;
	readonly state: SubscriptionState;
	/** Resolves once the subscription stops or fails, and never rejects. */
	readonly ended: Promise<ObservedOutcome>;
}

export type StartPulling = () => void;

export interface SubscriptionReports {
	readonly failed: (failure: ConsumerFailure) => void;
	readonly readFailed: (cause: unknown) => void;
	readonly sweepFailed: (cause: unknown) => void;
}

export class WorkerSubscription {
	private readonly shutdown = new AbortController();
	readonly signal: AbortSignal = this.shutdown.signal;
	private readonly lifetime = new ConsumerLifetime("starting");
	private preparing?: Promise<PreparedConsumer>;
	private pulling?: Promise<void>;
	private closing?: Promise<void>;
	private droppedCount = 0;
	private terms?: GoverningTerms;
	private waiting?: SubscriptionWaiting;
	private readonly copies = new LastCopies();
	private readonly deliveries = new InFlightWork();
	readonly observation: SubscriptionHealth;

	constructor(
		readonly sub: Subscription,
		private readonly reports: SubscriptionReports,
	) {
		const currentState = () => this.state;
		const identity = observeSubscription(sub);

		this.observation = Object.freeze({
			identity,
			get state() {
				return currentState();
			},
			ended: this.lifetime.ended.then((outcome) =>
				Object.freeze({ ...identity, ...outcome }),
			),
		});
	}

	get state(): SubscriptionState {
		if (this.waiting !== undefined && this.notStarted) return this.waiting;

		return this.lifetime.state;
	}

	get notStarted(): boolean {
		return this.lifetime.state.status === "starting";
	}

	wait(waiting: SubscriptionWaiting): void {
		this.waiting = waiting;
	}

	get dropped(): number {
		return this.droppedCount;
	}

	countDropped(): void {
		this.droppedCount++;
	}

	run(msg: DeliveredMessage, attempt: Attempt): Promise<void> {
		if (this.sub.delivery === DeliveryMode.Broadcast) {
			return this.copies.runUnlessRunning(msg, attempt);
		}

		return attempt(() => msg);
	}

	get acceptsDelivery(): boolean {
		const status = this.state.status;
		return status === "starting" || status === "running";
	}

	govern(recorded: RecordedSettings): void {
		this.terms?.govern(recorded);
	}

	async prepare(
		consumer: Consumer,
		terms: GoverningTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<StartPulling> {
		this.terms = terms;
		this.waiting = undefined;
		this.preparing = Promise.try(() => {
			signal.throwIfAborted();
			return consumer.prepare(
				this.sub,
				terms,
				(msg) => this.deliveries.track(deliver(msg)),
				signal,
			);
		});

		const prepared = await this.preparing;

		prepared.lifetime.observeReadFailures(this.reports.readFailed);
		prepared.lifetime.observeSweepFailures(this.reports.sweepFailed);
		prepared.lifetime.observeEnd((outcome) => {
			if (outcome.status === "terminal") this.reportFailure(outcome);
		});

		return () => {
			this.pulling = this.pull(prepared);
		};
	}

	reportFailure(failure: ConsumerFailure): void {
		if (this.closing) return;

		this.lifetime.end(failure);
		this.shutdown.abort(
			new SubscriptionEndedError({ ...this.observation.identity, ...failure }),
		);
		this.reports.failed(failure);
	}

	close(): Promise<void> {
		this.closing ??= this.dispose();
		return this.closing;
	}

	private async pull(prepared: PreparedConsumer): Promise<void> {
		if (!this.acceptsDelivery) return;

		try {
			await prepared.activate();
			this.lifetime.run();
		} catch (cause) {
			this.reportFailure(failureCausedBy(cause));
		}
	}

	private async dispose(): Promise<void> {
		this.lifetime.drain();

		const [stopped] = await Promise.allSettled([
			this.stopConsumer(),
			this.pulling,
		]);

		await this.deliveries.settled();

		if (stopped.status === "fulfilled") {
			this.lifetime.stop();
			return;
		}

		this.lifetime.fail("failed", stopped.reason);

		throw new ConsumerStopFailedError({
			topic: this.sub.topic.name,
			subscription: this.sub.name,
			cause: stopped.reason,
		});
	}

	private async stopConsumer(): Promise<void> {
		const [preparation] = await Promise.allSettled([this.preparing]);
		if (preparation.status === "fulfilled") await preparation.value?.stop();
	}
}
