import { Subscription } from "../domain/subscription";
import { activateConsumer } from "../mechanism/activate-consumer";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { retryUntilAborted } from "../mechanism/retry-until-aborted";
import { Clock } from "../ports/clock";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
	RunningConsumer,
} from "../ports/consumer";
import { ConsumerOutcome } from "../ports/consumer-observation";
import { Random } from "../ports/random";
import { refusedPermission } from "../ports/refused-permission";
import { TopologyLostError } from "../ports/topology-lost-error";
import { failureCausedBy, isLoss } from "./terminal-failure";
import { TopologyEndReason } from "./topology-end";

export interface PositionRecreation {
	readonly consumer: Consumer;
	readonly sub: Subscription;
	readonly terms: ConsumerTerms;
	readonly deliver: (msg: DeliveredMessage) => Promise<void>;
	readonly endingOf: (sub: Subscription) => Promise<TopologyEndReason>;
	readonly recreate: (sub: Subscription) => Promise<void>;
	readonly lost: (sub: Subscription) => void;
	readonly clock: Clock;
	readonly random: Random;
}

export class RecreatablePosition implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly stopping = new AbortController();
	private recovery: Promise<void> = Promise.resolve();
	private current: RunningConsumer;

	constructor(
		private readonly first: PreparedConsumer,
		private readonly recreation: PositionRecreation,
	) {
		this.current = first;
		this.follow(first);
	}

	async activate(): Promise<void> {
		await this.first.activate();
		this.owner.run();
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
		prepared.lifetime.observeEnd((outcome) => this.ended(outcome));
	}

	private ended(outcome: ConsumerOutcome): void {
		if (this.stopping.signal.aborted || !isLoss(outcome)) {
			this.owner.end(outcome);
			return;
		}

		this.recovery = this.recovered();
	}

	private async recovered(): Promise<void> {
		try {
			await this.recreated();
		} catch (cause) {
			if (this.stopping.signal.aborted) return;

			this.owner.end(failureCausedBy(cause));
		}
	}

	private async recreated(): Promise<void> {
		const { sub, endingOf } = this.recreation;
		const ending = await this.retrying(() => endingOf(sub));

		if (ending === "retired") {
			this.owner.fail("retired");
			return;
		}

		await this.positionRecreated();

		const next = await this.retrying(() => this.activated());

		this.current = next;
		this.follow(next);
	}

	private async positionRecreated(): Promise<void> {
		const { sub, recreate, lost } = this.recreation;
		try {
			await this.retrying(() => recreate(sub));
		} catch (cause) {
			if (refusedPermission(cause)) lost(sub);

			throw cause;
		}

		lost(sub);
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
}
