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
	totalReads = 0;
	private failure?: unknown;
	private failingTopic?: Topic;
	private gapsFailure?: unknown;
	private lossFailure?: unknown;
	private readonly holds = new Map<keyof RetentionSweep, Promise<void>>();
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
		this.failingTopic = undefined;
		this.failure = cause;
	}

	failOn(topic: Topic, cause: unknown): void {
		this.failingTopic = topic;
		this.failure = cause;
	}

	failGapsWith(cause: unknown): void {
		this.gapsFailure = cause;
	}

	failLossesWith(cause: unknown): void {
		this.lossFailure = cause;
	}

	restoreLosses(): void {
		this.lossFailure = undefined;
	}

	hold(call: keyof RetentionSweep): () => void {
		const released = Promise.withResolvers<void>();

		this.holds.set(call, released.promise);

		return () => released.resolve();
	}

	showGaps(totals: readonly SubscriptionGaps[]): void {
		this.totals = totals;
	}

	showBacklog(backlog: readonly SubscriptionBacklog[]): void {
		this.held = backlog;
	}

	countOnSweep(swept: readonly SweptGap[]): void {
		this.swept = swept;
	}

	expireOnSweep(expiries: readonly ParkedExpiry[]): void {
		this.expiries = expiries;
	}

	showPositions(observation: () => PositionObservation): void {
		this.observation = observation;
	}

	failObservationsWith(cause: unknown): void {
		this.observationFailure = cause;
	}

	failNextPositionDeleteWith(cause: unknown): void {
		this.deleteFailure = cause;
	}

	async sweep(sweep: TopicSweep): Promise<void> {
		this.sweeps.push(sweep);
		await this.holds.get("sweep");

		for (const gap of this.swept) sweep.counted(gap);

		for (const expiry of this.expiries) sweep.expired(expiry);

		if (this.failure === undefined) return;

		if (
			this.failingTopic === undefined ||
			this.failingTopic.equals(sweep.topic)
		) {
			throw this.failure;
		}
	}

	async gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		this.totalReads += 1;
		await this.holds.get("gaps");

		if (this.gapsFailure !== undefined) throw this.gapsFailure;

		return this.totals.filter(({ subscription }) =>
			subscription.topic.equals(topic),
		);
	}

	async backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		await this.holds.get("backlog");
		return this.held.filter(({ subscription }) =>
			subscription.topic.equals(topic),
		);
	}

	async recordLoss(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		this.losses.push({ subscription, resource });
		await this.holds.get("recordLoss");

		if (this.lossFailure !== undefined) throw this.lossFailure;
	}

	async observePositions(topic: Topic): Promise<PositionObservation> {
		await this.holds.get("observePositions");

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
		await this.holds.get("deleteInstancePosition");

		const failure = this.deleteFailure;

		this.deleteFailure = undefined;
		if (failure !== undefined) throw failure;

		this.deletedPositions.push(position);
	}
}
