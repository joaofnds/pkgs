import {
	InstancePosition,
	LostResource,
	PermittedSteps,
	PositionObservation,
	RetentionSweep,
	SubscriptionAddress,
	SubscriptionBacklog,
	SubscriptionGaps,
	SweepPermissions,
	SweepRefusedError,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { GapTotalsStore } from "./gap-totals-store";
import { InstancePositions } from "./instance-positions";
import { ParkingTrim } from "./parking-trim";
import { RedisConnection } from "./redis-connection";
import {
	parkingStreamKey,
	redriveStreamKey,
	subscriptionIndexKey,
	subscriptionOfGroup,
	sweepIntentKey,
	sweepLockKey,
	topicStreamKey,
} from "./redis-keys";
import { isErrorCode } from "./reply-codes";
import { groupsOf, streamDeleted } from "./stream-groups";
import { SweepIntents } from "./sweep-intents";
import { SweepClaim, SweepLock } from "./sweep-lock";
import { SweepTransactions } from "./sweep-transactions";
import { TopicTrim } from "./topic-trim";
import { trimAcknowledged } from "./trim-acknowledged";

/**
 * Removes what every subscription acknowledged from an untilAcknowledged
 * topic's stream and from each subscription's redrive stream, then the topic's
 * entries and each subscription's parked messages stored before their cutoffs.
 */
export class RedisRetentionSweep implements RetentionSweep {
	private readonly permissions = new SweepPermissions((cause) =>
		isErrorCode(cause, "NOPERM"),
	);
	private readonly lock: SweepLock;
	private readonly intents: SweepIntents;
	private readonly topicTrim: TopicTrim;
	private readonly parkingTrim: ParkingTrim;
	private readonly totals: GapTotalsStore;
	private readonly positions: InstancePositions;

	constructor(
		private readonly control: RedisConnection,
		transactions: SweepTransactions,
		instanceId: string,
	) {
		this.lock = new SweepLock(control, transactions, instanceId);
		this.intents = new SweepIntents(control, transactions);
		this.topicTrim = new TopicTrim(control, transactions, this.intents);
		this.parkingTrim = new ParkingTrim(transactions, this.intents);
		this.totals = new GapTotalsStore(control);
		this.positions = new InstancePositions(control);
	}

	observePositions(topic: Topic): Promise<PositionObservation> {
		return this.positions.observe(topic);
	}

	deleteInstancePosition(position: InstancePosition): Promise<void> {
		return this.positions.delete(position);
	}

	/** An instance that lacks the rights for a step leaves the lock alone, so an instance that holds them sweeps the topic each period. */
	async sweep(sweep: TopicSweep): Promise<void> {
		const steps = this.permissions.steps(sweep.topic);
		try {
			if ((await this.claim(steps, sweep)) === "held") return;

			await this.runClaimed(steps, sweep);
		} catch (cause) {
			throw refusalOf(cause);
		}
	}

	lost(
		subscription: SubscriptionAddress,
		resource: LostResource,
	): Promise<void> {
		return this.totals.lost(subscription, resource);
	}

	gaps(topic: Topic): Promise<readonly SubscriptionGaps[]> {
		return this.totals.read(topic);
	}

	async backlog(topic: Topic): Promise<readonly SubscriptionBacklog[]> {
		const groups = await groupsOf(this.control, topicStreamKey(topic));
		const subscriptions = groups.flatMap(({ name, lag }) => {
			const subscription = subscriptionOfGroup(topic, String(name));

			return subscription === undefined ? [] : [{ subscription, lag }];
		});

		return Promise.all(
			subscriptions.map(async ({ subscription, lag }) => {
				const parked = await this.control.xLen(parkingStreamKey(subscription));

				return typeof lag === "number"
					? { subscription, lag, parked }
					: { subscription, parked };
			}),
		);
	}

	private async claim(
		steps: PermittedSteps,
		{ topic, periodMs }: TopicSweep,
	): Promise<SweepClaim | undefined> {
		if (steps.lacksRights) return undefined;

		return steps.run(sweepLockKey(topic), () =>
			this.lock.claim(topic, periodMs),
		);
	}

	/** A sweep that failed saves no other instance any work, so it frees the topic. */
	private async runClaimed(
		steps: PermittedSteps,
		sweep: TopicSweep,
	): Promise<void> {
		try {
			await this.runSteps(steps, sweep);

			const refusal = steps.refusal();
			if (refusal !== undefined) throw refusal;
		} catch (cause) {
			await this.lock.release(sweep.topic);

			throw cause;
		}
	}

	private async runSteps(
		steps: PermittedSteps,
		sweep: TopicSweep,
	): Promise<void> {
		const { topic, strategy, parkings, signal } = sweep;
		const stream = topicStreamKey(topic);

		if (strategy === "untilAcknowledged")
			await steps.run(stream, () =>
				this.trimPresent(stream, "everything", signal),
			);
		await steps.run(subscriptionIndexKey(topic), () =>
			this.trimRedriveStreams(steps, topic, signal),
		);
		await steps.run(sweepIntentKey(topic), () =>
			this.intents.settleDead(sweep),
		);
		await steps.run(stream, () => this.topicTrim.trim(sweep));

		for (const parking of parkings)
			await steps.run(parkingStreamKey(parking.subscription), () =>
				this.parkingTrim.trim(parking, sweep),
			);
	}

	/** Uses no transaction, so it runs ahead of the steps that need one and frees memory where the server refuses them. */
	private async trimRedriveStreams(
		steps: PermittedSteps,
		topic: Topic,
		signal: AbortSignal,
	): Promise<void> {
		const groups = await this.control.sMembers(subscriptionIndexKey(topic));

		for (const group of groups) {
			const subscription = subscriptionOfGroup(topic, group);
			if (subscription === undefined) continue;

			const stream = redriveStreamKey(subscription);

			await steps.run(stream, () =>
				this.trimPresent(stream, "nothing", signal),
			);
		}
	}

	private async trimPresent(
		stream: string,
		withoutGroups: "everything" | "nothing",
		signal: AbortSignal,
	): Promise<void> {
		if (await streamDeleted(this.control, stream)) return;

		await trimAcknowledged(this.control, stream, withoutGroups, signal);
	}
}

function refusalOf(cause: unknown): unknown {
	if (isErrorCode(cause, "NOPERM"))
		return new SweepRefusedError("permission", cause);

	if (isErrorCode(cause, "OOM")) return new SweepRefusedError("memory", cause);

	return cause;
}
