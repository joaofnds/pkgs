import { Subscription } from "../domain/subscription";
import { retryUntilAborted } from "../mechanism/retry-until-aborted";
import { untilAborted } from "../mechanism/until-aborted";
import { Clock } from "../ports/clock";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { Random } from "../ports/random";
import { refusedPermission } from "../ports/topology-read-refused-error";
import { LossCheckedObservation } from "./loss-checked-observation";
import { startDeadline } from "./reserved-deadline";
import { TopologyEndReason } from "./topology-end";

export const LOSS_CHECK_DEADLINE_MS = 30_000;

export interface LossCheckingOptions {
	readonly consumer: Consumer;
	readonly endingOf: (sub: Subscription) => Promise<TopologyEndReason>;
	readonly clock: Clock;
	readonly random: Random;
}

export class LossCheckingConsumer implements Consumer {
	constructor(private readonly options: LossCheckingOptions) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const { consumer } = this.options;
		const prepared = await consumer.prepare(sub, terms, deliver, signal);
		const stopping = new AbortController();

		return {
			lifetime: new LossCheckedObservation(prepared.lifetime, (failed) =>
				this.explained(sub, failed, stopping.signal),
			),
			activate: () => prepared.activate(),
			stop: () => {
				stopping.abort();

				return prepared.stop();
			},
		};
	}

	private async explained(
		sub: Subscription,
		failed: (cause: unknown) => void,
		stopping: AbortSignal,
	): Promise<TopologyEndReason> {
		const { endingOf, clock, random } = this.options;
		const { deadline, cancel } = startDeadline(
			clock,
			"loss-check",
			LOSS_CHECK_DEADLINE_MS,
		);
		const signal = AbortSignal.any([stopping, deadline]);
		const reading = retryUntilAborted({
			attempt: () => endingOf(sub),
			isPermanent: refusedPermission,
			failed,
			clock,
			random,
			signal,
		});

		try {
			return await untilAborted(reading, signal);
		} catch (cause) {
			if (!stopping.aborted) failed(cause);

			return "lost";
		} finally {
			cancel();
		}
	}
}
