import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import {
	LostResource,
	ParkedExpiry,
	RetentionSweep,
	SubscriptionGaps,
	SweptGap,
	TopicSweep,
} from "../ports/retention-sweep";

export class RecordingRetentionSweep implements RetentionSweep {
	readonly sweeps: TopicSweep[] = [];
	readonly losses: {
		readonly subscription: SubscriptionAddress;
		readonly resource: LostResource;
	}[] = [];
	private failure?: unknown;
	private failingTopic?: Topic;
	private gapsFailure?: unknown;
	private lossFailure?: unknown;
	private hold?: Promise<void>;
	private totals: readonly SubscriptionGaps[] = [];
	private swept: readonly SweptGap[] = [];
	private expiries: readonly ParkedExpiry[] = [];

	failWith(cause: unknown): void {
		this.failure = cause;
	}

	failOn(topic: Topic, cause: unknown): void {
		this.failingTopic = topic;
		this.failure = cause;
	}

	failGapsWith(cause: unknown): void {
		this.gapsFailure = cause;
	}

	/** Fails each loss record with `cause`, until called with `undefined`. */
	failLossesWith(cause: unknown): void {
		this.lossFailure = cause;
	}

	holdUntil(release: Promise<void>): void {
		this.hold = release;
	}

	holdGaps(totals: readonly SubscriptionGaps[]): void {
		this.totals = totals;
	}

	countOnSweep(swept: readonly SweptGap[]): void {
		this.swept = swept;
	}

	expireOnSweep(expiries: readonly ParkedExpiry[]): void {
		this.expiries = expiries;
	}

	async sweep(sweep: TopicSweep): Promise<void> {
		this.sweeps.push(sweep);
		await this.hold;
		for (const gap of this.swept) sweep.counted(gap);
		for (const expiry of this.expiries) sweep.expired(expiry);
		if (this.failure === undefined) return;
		if (
			this.failingTopic === undefined ||
			this.failingTopic.equals(sweep.topic)
		)
			throw this.failure;
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		if (this.gapsFailure !== undefined) throw this.gapsFailure;

		return this.totals.filter(({ subscription }) =>
			subscription.topic.equals(topic),
		);
	}

	async lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		this.losses.push({ subscription, resource });
		await this.hold;
		if (this.lossFailure !== undefined) throw this.lossFailure;
	}
}
