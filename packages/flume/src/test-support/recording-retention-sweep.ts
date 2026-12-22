import { SubscriptionAddress } from "../domain/subscription-address";
import { Topic } from "../domain/topic";
import {
	InstancePosition,
	LostResource,
	ParkedExpiry,
	PositionObservation,
	RetentionSweep,
	SubscriptionBacklog,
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
	/** How many times the gap totals of a topic were read. */
	totalReads = 0;
	private failure?: unknown;
	private failingTopic?: Topic;
	private gapsFailure?: unknown;
	private lossFailure?: unknown;
	private hold?: Promise<void>;
	private totals: readonly SubscriptionGaps[] = [];
	private held: readonly SubscriptionBacklog[] = [];
	private swept: readonly SweptGap[] = [];
	private expiries: readonly ParkedExpiry[] = [];
	private observation: () => PositionObservation = () => ({
		connection: "first",
		positions: [],
	});
	private observationFailure?: unknown;
	private deleteFailure?: unknown;
	readonly deletedPositions: InstancePosition[] = [];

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

	holdBacklog(backlog: readonly SubscriptionBacklog[]): void {
		this.held = backlog;
	}

	countOnSweep(swept: readonly SweptGap[]): void {
		this.swept = swept;
	}

	expireOnSweep(expiries: readonly ParkedExpiry[]): void {
		this.expiries = expiries;
	}

	/** Answers each later observation of a topic with the positions of that topic `observation` holds when made. */
	showPositions(observation: () => PositionObservation): void {
		this.observation = observation;
	}

	failObservationsWith(cause: unknown): void {
		this.observationFailure = cause;
	}

	/** Fails the next delete of an instance's position with `cause`, and lets later ones succeed. */
	failNextPositionDeleteWith(cause: unknown): void {
		this.deleteFailure = cause;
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
		this.totalReads += 1;
		if (this.gapsFailure !== undefined) throw this.gapsFailure;

		return this.totals.filter(({ subscription }) =>
			subscription.topic.equals(topic),
		);
	}

	async backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		return this.held.filter(({ subscription }) =>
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

	async observePositions(topic: Topic): Promise<PositionObservation> {
		if (this.observationFailure !== undefined) throw this.observationFailure;

		const { connection, positions } = this.observation();
		return {
			connection,
			positions: positions.filter(({ subscription }) =>
				subscription.topic.equals(topic),
			),
		};
	}

	async deleteInstancePosition(position: InstancePosition): Promise<void> {
		const failure = this.deleteFailure;
		this.deleteFailure = undefined;
		if (failure !== undefined) throw failure;

		this.deletedPositions.push(position);
	}
}
