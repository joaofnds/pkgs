import {
	FlumeInstance,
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
import { SweepLock } from "./sweep-lock";
import { sweepPermissions } from "./sweep-permissions";
import { SweepTransactions } from "./sweep-transactions";
import { TopicTrim } from "./topic-trim";
import { RemovedWithoutGroups, trimAcknowledged } from "./trim-acknowledged";

export class RedisRetentionSweep implements RetentionSweep {
	private readonly permissions: SweepPermissions;
	private readonly lock: SweepLock;
	private readonly intents: SweepIntents;
	private readonly topicTrim: TopicTrim;
	private readonly parkingTrim: ParkingTrim;
	private readonly totals: GapTotalsStore;
	private readonly positions: InstancePositions;

	constructor(
		private readonly control: RedisConnection,
		transactions: SweepTransactions,
		instance: Pick<FlumeInstance, "id" | "clock">,
	) {
		this.permissions = sweepPermissions(instance.clock);
		this.lock = new SweepLock(control, transactions, instance.id);
		this.intents = new SweepIntents(control, transactions);
		this.topicTrim = new TopicTrim(control, transactions, this.intents);
		this.parkingTrim = new ParkingTrim(transactions, this.intents);
		this.totals = new GapTotalsStore(control);
		this.positions = new InstancePositions(control, instance.clock);
	}

	observePositions(topic: Topic): Promise<PositionObservation> {
		return this.positions.observe(topic);
	}

	deleteInstancePosition(position: InstancePosition): Promise<void> {
		return this.positions.delete(position);
	}

	async sweep(sweep: TopicSweep): Promise<void> {
		try {
			await this.permissions.attempt(sweep.topic, (steps) =>
				this.sweepPermitted(steps, sweep),
			);
		} catch (cause) {
			if (isErrorCode(cause, "OOM"))
				throw new SweepRefusedError({ reason: "memory", cause });

			throw cause;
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

	/** An instance that lacks the rights for a step leaves the lock alone, so an instance that holds them sweeps the topic each period. */
	private async sweepPermitted(
		steps: PermittedSteps,
		sweep: TopicSweep,
	): Promise<void> {
		if (steps.lacksRights) return this.runSteps(steps, sweep);

		const { topic, periodMs } = sweep;
		const claim = await steps.run(`lock ${sweepLockKey(topic)}`, () =>
			this.lock.claim(topic, periodMs),
		);
		if (claim.status === "ran" && claim.value === "held") return;

		try {
			await this.runSteps(steps, sweep);
		} catch (cause) {
			await this.lock.release(topic);

			throw cause;
		}

		if (steps.lacksRights) await this.lock.release(topic);
	}

	private async runSteps(
		steps: PermittedSteps,
		sweep: TopicSweep,
	): Promise<void> {
		const { topic, strategy, parkings, signal } = sweep;
		const stream = topicStreamKey(topic);

		if (strategy === "untilAcknowledged")
			await steps.run(removeAcknowledged(stream), () =>
				this.trimPresent(stream, "everything", signal),
			);

		await steps.run(`list ${subscriptionIndexKey(topic)}`, () =>
			this.trimRedriveStreams(steps, topic, signal),
		);
		await steps.run(`settle ${sweepIntentKey(topic)}`, () =>
			this.intents.settleDead(sweep),
		);
		await steps.run(removeAged(stream), () => this.topicTrim.trim(sweep));

		for (const parking of parkings)
			await steps.run(removeAged(parkingStreamKey(parking.subscription)), () =>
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

			await steps.run(removeAcknowledged(stream), () =>
				this.trimPresent(stream, "nothing", signal),
			);
		}
	}

	private async trimPresent(
		stream: string,
		withoutGroups: RemovedWithoutGroups,
		signal: AbortSignal,
	): Promise<void> {
		if (signal.aborted || (await streamDeleted(this.control, stream))) return;

		await trimAcknowledged(this.control, stream, withoutGroups, signal);
	}
}

function removeAcknowledged(stream: string): string {
	return `remove acknowledged messages from ${stream}`;
}

function removeAged(stream: string): string {
	return `remove aged messages from ${stream}`;
}
