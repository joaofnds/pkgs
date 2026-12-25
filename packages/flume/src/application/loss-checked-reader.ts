import { Subscription } from "../domain/subscription";
import { ConsumerLifetime } from "../mechanism/consumer-lifetime";
import { retryUntilAborted } from "../mechanism/retry-until-aborted";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import { PreparedConsumer } from "../ports/consumer";
import { ConsumerOutcome } from "../ports/consumer-observation";
import { Random } from "../ports/random";
import { refusedPermission } from "../ports/refused-permission";
import { startDeadline } from "./reserved-deadline";
import { failureOfEnding, isLoss } from "./terminal-failure";
import { TopologyEndReason } from "./topology-end";

const LOSS_CHECK_DEADLINE_MS = 30_000;

export interface LossCheck {
	readonly sub: Subscription;
	readonly endingOf: (sub: Subscription) => Promise<TopologyEndReason>;
	readonly clock: Clock;
	readonly random: Random;
}

export class LossCheckedReader implements PreparedConsumer {
	private readonly owner = new ConsumerLifetime("starting");
	readonly lifetime = this.owner.observation;
	private readonly stopping = new AbortController();

	constructor(
		private readonly prepared: PreparedConsumer,
		private readonly check: LossCheck,
	) {
		prepared.lifetime.observeReadFailures((cause) =>
			this.owner.readFailed(cause),
		);
		prepared.lifetime.observeSweepFailures((cause) =>
			this.owner.sweepFailed(cause),
		);
		prepared.lifetime.observeTerminal((outcome) => this.ended(outcome));
	}

	async activate(): Promise<void> {
		await this.prepared.activate();
		this.owner.run();
	}

	stop(): Promise<void> {
		this.stopping.abort();
		return this.prepared.stop();
	}

	private ended(outcome: ConsumerOutcome): void {
		if (isLoss(outcome)) {
			void this.explain(outcome);
		} else {
			this.owner.end(outcome);
		}
	}

	private async explain(loss: ConsumerOutcome): Promise<void> {
		const reason = await this.recordedEnding();
		this.owner.end(reason === "retired" ? failureOfEnding({ reason }) : loss);
	}

	private async recordedEnding(): Promise<TopologyEndReason> {
		const { sub, endingOf, clock, random } = this.check;
		const { deadline, cancel } = startDeadline(
			clock,
			"loss-check",
			LOSS_CHECK_DEADLINE_MS,
		);
		const stopping = this.stopping.signal;
		const signal = AbortSignal.any([stopping, deadline]);
		const reading = retryUntilAborted({
			attempt: () => endingOf(sub),
			isPermanent: refusedPermission,
			failed: (cause) => this.owner.readFailed(cause),
			clock,
			random,
			signal,
		});

		try {
			return await untilAborted(reading, signal);
		} catch (cause) {
			if (!stopping.aborted) this.owner.readFailed(cause);
			return "lost";
		} finally {
			cancel();
		}
	}
}
