import { Subscription } from "../domain/subscription";
import { activateConsumer } from "../mechanism/activate-consumer";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { reconnectDelayMs } from "../mechanism/reconnect-delay";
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
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyEndReason } from "./topology-end";

export interface PositionRecreation {
	readonly consumer: Consumer;
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	/** Re-reads the record entries of the subscription and its topic, and rejects when it cannot read them. */
	readonly endingOf: (sub: Subscription) => Promise<TopologyEndReason>;
	/** Creates the subscription's position at new messages, or rejects with `TopologyLostError` when its topic is gone. */
	readonly recreate: (sub: Subscription) => Promise<void>;
	/** Records that the subscription lost an unknown number of messages. */
	readonly lost: (sub: Subscription) => void;
	readonly clock: Clock;
	readonly random: Random;
}

/** A broadcast consumer that, when the broker deletes its position while it reads, re-reads its record entries and, unless its subscription was retired, creates the position again at new messages and goes on reading. */
export class RecreatablePosition implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime();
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
				const recovering =
					current.status === "stopped" || current.status === "terminal";
				return owner.state.status === "running" && !recovering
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
			this.owner.fail("lost", cause);
		}
	}

	private async recreated(): Promise<void> {
		const { sub } = this.recreation;
		const ending = await this.retrying(() => this.recreation.endingOf(sub));
		if (ending === undefined || this.stopping.signal.aborted) return;

		if (ending === "retired") {
			this.owner.fail("retired");
			return;
		}

		const recreated = await this.retrying(async () => {
			await this.recreation.recreate(sub);
			return true;
		});
		if (!recreated || this.stopping.signal.aborted) return;

		this.recreation.lost(sub);
		const next = await this.retrying(() => this.activated());
		if (!next) return;

		this.current = next;
		this.follow(next);
	}

	private async activated(): Promise<RunningConsumer | undefined> {
		const { consumer, sub, terms, deliver } = this.recreation;
		const next = await activateConsumer(
			await consumer.prepare(sub, terms, deliver, this.stopping.signal),
		);
		if (!this.stopping.signal.aborted) return next;

		await next.stop();
		return undefined;
	}

	private async retrying<T>(step: () => Promise<T>): Promise<T | undefined> {
		for (let failed = 0; !this.stopping.signal.aborted; failed++) {
			try {
				return await step();
			} catch (cause) {
				if (cause instanceof TopologyLostError) throw cause;
				if (this.stopping.signal.aborted) return undefined;

				this.owner.readFailed(cause);
				await this.pause(reconnectDelayMs(this.recreation.random, failed));
			}
		}
		return undefined;
	}

	private pause(delayMs: number): Promise<void> {
		const { signal } = this.stopping;
		return new Promise((resolve) => {
			const woken = () => {
				cancel();
				signal.removeEventListener("abort", woken);
				resolve();
			};
			const cancel = this.recreation.clock.after(delayMs, woken);
			signal.addEventListener("abort", woken);
		});
	}

	private settle(outcome: ConsumerOutcome): void {
		if (outcome.status === "stopped") this.owner.stop();
		else this.owner.fail(outcome.reason, outcome.cause);
	}
}

function isLoss(outcome: ConsumerOutcome): boolean {
	return outcome.status === "terminal" && outcome.reason === "lost";
}
