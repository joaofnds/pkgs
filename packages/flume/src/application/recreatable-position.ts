import { Subscription } from "../domain/subscription";
import { activateConsumer } from "../mechanism/activate-consumer";
import { ConsumerLifetime, hasEnded } from "../mechanism/consumer-lifetime";
import { InFlightWork } from "../mechanism/in-flight-work";
import { retryUntilAborted } from "../mechanism/retry-until-aborted";
import { Clock } from "../ports/clock";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
	RunningConsumer,
} from "../ports/consumer";
import {
	ConsumerObservation,
	ConsumerOutcome,
} from "../ports/consumer-observation";
import { Random } from "../ports/random";
import { refusedPermission } from "../ports/refused-permission";
import { TopologyLostError } from "../ports/topology-lost-error";
import { isLoss } from "./terminal-failure";
import { TopologyEndReason } from "./topology-end";

export interface PositionRecreation {
	readonly consumer: Consumer;
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly deliveries: InFlightWork;
	readonly endingOf: (sub: Subscription) => Promise<TopologyEndReason>;
	readonly recreate: (sub: Subscription) => Promise<void>;
	readonly lost: (sub: Subscription) => void;
	readonly clock: Clock;
	readonly random: Random;
}

export class RecreatablePosition implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("running");
	private readonly stopping = new AbortController();
	private recovery: Promise<void> = Promise.resolve();
	private current: RunningConsumer;
	readonly lifetime: ConsumerObservation;

	constructor(
		private readonly first: PreparedConsumer,
		private readonly recreation: PositionRecreation,
	) {
		this.current = first;

		const owner = this.owner;
		const position = this;

		this.lifetime = Object.freeze({
			get state() {
				const current = position.current.lifetime.state;

				return owner.state.status === "running" && !hasEnded(current)
					? current
					: owner.state;
			},
			terminal: owner.terminal,
			observeTerminal: (listener: (outcome: ConsumerOutcome) => void) =>
				owner.observeTerminal(listener),
			observeReadFailures: (listener: (cause: unknown) => void) =>
				owner.observeReadFailures(listener),
			observeSweepFailures: (listener: (cause: unknown) => void) =>
				owner.observeSweepFailures(listener),
		});

		this.follow(first);
	}

	activate(): Promise<void> {
		return this.first.activate();
	}

	async stop(): Promise<void> {
		this.stopping.abort();

		await this.recovery;
		await this.current.stop();

		this.owner.stop();
	}

	private follow(prepared: RunningConsumer): void {
		prepared.lifetime.observeReadFailures((cause) =>
			this.owner.readFailed(cause),
		);
		prepared.lifetime.observeSweepFailures((cause) =>
			this.owner.sweepFailed(cause),
		);
		prepared.lifetime.observeTerminal((outcome) => this.ended(outcome));
	}

	private ended(outcome: ConsumerOutcome): void {
		if (this.stopping.signal.aborted || !isLoss(outcome)) {
			this.settle(outcome);
			return;
		}

		this.recovery = this.recovered();
	}

	private async recovered(): Promise<void> {
		try {
			await this.recreated();
		} catch (cause) {
			if (this.stopping.signal.aborted) return;

			this.owner.fail("lost", cause);
		}
	}

	private async recreated(): Promise<void> {
		const { sub, endingOf, recreate, lost, deliveries } = this.recreation;
		const { signal } = this.stopping;
		const ending = await this.retrying(() => endingOf(sub));

		signal.throwIfAborted();

		if (ending === "retired") {
			this.owner.fail("retired");
			return;
		}

		await this.retrying(() => recreate(sub));

		signal.throwIfAborted();

		lost(sub);

		await deliveries.drained(signal);

		const next = await this.retrying(() => this.activated());

		this.current = next;
		this.follow(next);
	}

	private async activated(): Promise<RunningConsumer> {
		const { consumer, sub, terms, deliver } = this.recreation;

		return activateConsumer(
			await consumer.prepare(sub, terms, deliver, this.stopping.signal),
		);
	}

	private retrying<T>(attempt: () => Promise<T>): Promise<T> {
		const { clock, random } = this.recreation;

		return retryUntilAborted({
			attempt,
			isPermanent: (cause) =>
				cause instanceof TopologyLostError || refusedPermission(cause),
			failed: (cause) => this.owner.readFailed(cause),
			clock,
			random,
			signal: this.stopping.signal,
		});
	}

	private settle(outcome: ConsumerOutcome): void {
		if (outcome.status === "stopped") this.owner.stop();
		else this.owner.fail(outcome.reason, outcome.cause);
	}
}
