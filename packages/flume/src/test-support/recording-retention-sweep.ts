import { Topic } from "../domain/topic";
import {
	RetentionSweep,
	SubscriptionGaps,
	TopicSweep,
} from "../ports/retention-sweep";

export class RecordingRetentionSweep implements RetentionSweep {
	readonly sweeps: TopicSweep[] = [];
	private failure?: unknown;
	private gapsFailure?: unknown;
	private hold?: Promise<void>;
	private totals: readonly SubscriptionGaps[] = [];

	failWith(cause: unknown): void {
		this.failure = cause;
	}

	failGapsWith(cause: unknown): void {
		this.gapsFailure = cause;
	}

	holdUntil(release: Promise<void>): void {
		this.hold = release;
	}

	holdGaps(totals: readonly SubscriptionGaps[]): void {
		this.totals = totals;
	}

	async sweep(sweep: TopicSweep): Promise<void> {
		this.sweeps.push(sweep);
		await this.hold;
		if (this.failure !== undefined) throw this.failure;
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		if (this.gapsFailure !== undefined) throw this.gapsFailure;

		return this.totals.filter(({ subscription }) =>
			subscription.topic.equals(topic),
		);
	}
}
