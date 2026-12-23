import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { InFlightWork } from "../mechanism/in-flight-work";
import { rejections } from "../mechanism/rejections";
import {
	Consumer,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import {
	ConsumerFailure,
	ConsumerOutcome,
	ConsumerState,
} from "../ports/consumer-observation";
import { SubscriptionObservation } from "../ports/probe";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { GoverningTerms } from "./governing-terms";
import { Attempt, LastCopies } from "./last-copies";
import { observeSubscription } from "./observe-subscription";
import { RecordedSettings } from "./recorded-settings";
import { failedBy } from "./terminal-failure";

type SubscriptionOutcome = ConsumerOutcome & SubscriptionObservation;

export interface SubscriptionHealth {
	readonly identity: SubscriptionObservation;
	readonly state: ConsumerState;
	readonly terminal: Promise<SubscriptionOutcome>;
	observeTerminal(listener: (outcome: SubscriptionOutcome) => void): () => void;
}

export type StartPulling = (until: AbortSignal) => void;

interface AttachedConsumer {
	readonly handle: PreparedConsumer;
	readonly detach: () => void;
}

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
	private attached?: AttachedConsumer;
	private pulling?: Promise<void>;
	private closing?: Promise<void>;
	private droppedCount = 0;
	private terms?: GoverningTerms;
	private readonly copies = new LastCopies();
	private readonly deliveries = new InFlightWork();
	readonly observation: SubscriptionHealth;

	constructor(
		readonly sub: Subscription,
		private readonly reports: SubscriptionReports,
	) {
		const currentState = () => this.state;
		const identity = observeSubscription(sub);
		const identify = (outcome: ConsumerOutcome): SubscriptionOutcome =>
			Object.freeze({ ...identity, ...outcome });

		this.observation = Object.freeze({
			identity,
			get state() {
				return currentState();
			},
			terminal: this.lifetime.terminal.then(identify),
			observeTerminal: (listener: (outcome: SubscriptionOutcome) => void) =>
				this.lifetime.observeTerminal((outcome) => listener(identify(outcome))),
		});
	}

	get state(): ConsumerState {
		const state = this.lifetime.state;
		if (state.status === "starting" && this.pulling && this.attached)
			return this.attached.handle.lifetime.state;

		return state;
	}

	get dropped(): number {
		return this.droppedCount;
	}

	countDropped(): void {
		this.droppedCount++;
	}

	run(msg: DeliveredMessage, attempt: Attempt): Promise<void> {
		if (this.sub.delivery === DeliveryMode.Broadcast)
			return this.copies.runUnlessRunning(msg, attempt);

		return attempt(() => msg);
	}

	get acceptsDelivery(): boolean {
		const { status } = this.state;

		return (
			this.pulling !== undefined &&
			(status === "starting" || status === "running")
		);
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
		this.preparing = Promise.resolve().then(() => {
			signal.throwIfAborted();

			return consumer.prepare(
				this.sub,
				terms,
				(msg) => this.deliveries.track(deliver(msg)),
				signal,
			);
		});

		const handle = await this.preparing;

		handle.lifetime.observeReadFailures(this.reports.readFailed);
		handle.lifetime.observeSweepFailures(this.reports.sweepFailed);
		this.attached = {
			handle,
			detach: handle.lifetime.observeTerminal((outcome) =>
				this.consumerEnded(outcome, signal),
			),
		};

		return (until) => this.startPulling(handle, until);
	}

	private startPulling(handle: PreparedConsumer, signal: AbortSignal): void {
		this.pulling = Promise.resolve()
			.then(() => {
				if (!signal.aborted && this.acceptsDelivery) return handle.activate();
			})
			.catch((cause: unknown) => {
				if (signal.aborted || this.lifetime.state.status === "terminal") return;

				this.reportFailure(failedBy(cause));
			});
	}

	reportFailure(failure: ConsumerFailure): void {
		this.reports.failed(failure);
		this.end(failure);
	}

	end(failure: ConsumerFailure): void {
		this.shutdown.abort();
		this.lifetime.fail(failure.reason, failure.cause);
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;

		const barrier = Promise.withResolvers<void>();

		this.closing = barrier.promise;
		this.lifetime.drain();
		void this.dispose().then(barrier.resolve, barrier.reject);

		return this.closing;
	}

	private consumerEnded(outcome: ConsumerOutcome, start: AbortSignal): void {
		this.shutdown.abort();

		if (outcome.status === "terminal") {
			this.reportFailure(outcome);
			return;
		}

		if (this.pulling || start.aborted) {
			this.lifetime.stop();
			return;
		}

		this.reportFailure(
			failedBy(new Error("prepared subscription stopped before activation")),
		);
	}

	private async dispose(): Promise<void> {
		if (!this.attached) await Promise.allSettled([this.preparing]);

		const disposed = await Promise.allSettled([
			Promise.try(() => this.attached?.detach()),
			Promise.try(() => this.attached?.handle.stop()),
			this.pulling,
		]);

		await this.deliveries.settled();

		const failures = rejections(disposed);
		if (failures.length === 0) {
			this.lifetime.stop();
			return;
		}

		const cause =
			failures.length === 1
				? failures[0]
				: new AggregateError(failures, "subscription shutdown failed");

		this.lifetime.fail("failed", cause);

		throw new ConsumerStopFailedError({
			topic: this.sub.topic.name,
			subscription: this.sub.name,
			cause,
		});
	}
}
