import { broadcastThresholdMs } from "../domain/broadcast-threshold";
import { DeliveryMode } from "../domain/delivery-mode";
import { SubscriptionAddress } from "../domain/subscription-address";
import {
	SubscriptionEntry,
	SubscriptionSettings,
} from "../domain/subscription-entry";
import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topic-entry";
import { UnreadableRecordEntryError } from "../domain/unreadable-record-entry-error";
import { SweepPermissions } from "../mechanism/sweep-permissions";
import { refusedPermission } from "../ports/refused-permission";
import {
	InstancePosition,
	ParkedExpiry,
	RetentionSweep,
	SweptGap,
} from "../ports/retention-sweep";
import { TopologyStore } from "../ports/topology-store";
import { DeadPositions, DeadPositionsOptions } from "./dead-positions";
import { subscriptionEntry, topicEntry } from "./entry-ref";
import { ServerClock } from "./server-clock";
import { TopologyRecord } from "./topology-record";

export interface TopicCleanupOptions extends DeadPositionsOptions {
	readonly store: RetentionSweep;
	readonly serverClock: ServerClock;
	readonly topology: TopologyStore;
	readonly failed: (topic: Topic, cause: unknown) => void;
	readonly counted: (gap: SweptGap) => void;
	readonly expired: (expiry: ParkedExpiry) => void;
}

export interface SweepTurn {
	readonly topic: Topic;
	readonly settings: TopicSettings;
	readonly periodMs: number;
	readonly signal: AbortSignal;
}

interface ListedSubscription {
	readonly subscription: SubscriptionAddress;
	readonly entry: SubscriptionEntry;
}

interface ActiveSubscription {
	readonly subscription: SubscriptionAddress;
	readonly settings: SubscriptionSettings;
}

interface PermittedDelete {
	readonly topic: Topic;
	readonly step: string;
	readonly work: () => Promise<void>;
}

export class TopicCleanup {
	private readonly record: TopologyRecord;
	private readonly permissions: SweepPermissions;
	private readonly deadPositions: DeadPositions;

	constructor(private readonly options: TopicCleanupOptions) {
		this.record = new TopologyRecord(options.topology);
		this.permissions = new SweepPermissions({
			clock: options.clock,
			deniedPermission: refusedPermission,
		});
		this.deadPositions = new DeadPositions(options);
	}

	async clean(turn: SweepTurn): Promise<void> {
		const recorded = await this.record.maybeEntry(topicEntry(turn.topic));
		if (recorded?.state === "retired") {
			return this.whilePermitted({
				topic: turn.topic,
				step: `delete retired topic "${turn.topic.name}"`,
				work: () => this.deleteRetired(turn.topic),
			});
		}

		const listed = await this.listed(turn.topic);

		for (const { subscription, entry } of listed) {
			if (entry.state === "retired") {
				await this.deleteRetiredPosition(subscription);
			}
		}

		await this.removeDeadPositions(turn.topic, listed);
		await this.removeExpired(
			{ ...turn, settings: recorded?.settings ?? turn.settings },
			listed,
		);
	}

	private async deleteRetired(topic: Topic): Promise<void> {
		const subscriptions = await this.options.topology.listSubscriptions(topic);

		for (const subscription of subscriptions) {
			await this.options.topology.deletePosition(subscription);
		}

		await this.options.topology.deleteTopic(topic);
	}

	private async listed(topic: Topic): Promise<readonly ListedSubscription[]> {
		const subscriptions = await this.options.topology.listSubscriptions(topic);
		const listed: ListedSubscription[] = [];

		for (const subscription of subscriptions) {
			const entry = await this.maybeEntryOf(subscription);
			if (entry) listed.push({ subscription, entry });
		}

		return listed;
	}

	private async maybeEntryOf(
		subscription: SubscriptionAddress,
	): Promise<SubscriptionEntry | undefined> {
		try {
			return await this.record.maybeEntry(subscriptionEntry(subscription));
		} catch (cause) {
			if (!(cause instanceof UnreadableRecordEntryError)) throw cause;

			this.options.failed(subscription.topic, cause);

			return undefined;
		}
	}

	private async deleteRetiredPosition(
		subscription: SubscriptionAddress,
	): Promise<void> {
		const { topic, namespace, name } = subscription;
		try {
			await this.whilePermitted({
				topic,
				step: `delete the position of retired subscription "${name}" in namespace "${namespace}"`,
				work: () => this.options.topology.deletePosition(subscription),
			});
		} catch (cause) {
			this.options.failed(topic, cause);
		}
	}

	private async whilePermitted({
		topic,
		step,
		work,
	}: PermittedDelete): Promise<void> {
		await this.permissions.attempt(topic, (steps) => steps.run(step, work));
	}

	private async removeDeadPositions(
		topic: Topic,
		listed: readonly ListedSubscription[],
	): Promise<void> {
		const { store, failed } = this.options;
		try {
			const dead = await this.deadPositions.find({
				topic,
				thresholds: broadcastThresholds(listed),
				observe: () => store.observePositions(topic),
			});
			for (const position of dead) {
				await this.deleteDeadPosition(topic, position);
			}
		} catch (cause) {
			failed(topic, cause);
		}
	}

	private async deleteDeadPosition(
		topic: Topic,
		position: InstancePosition,
	): Promise<void> {
		const { store, failed } = this.options;

		try {
			await store.deleteInstancePosition(position);
		} catch (cause) {
			failed(topic, cause);
			return;
		}

		this.deadPositions.deleted(topic, position);
	}

	private async removeExpired(
		{ topic, settings: { strategy, maxAgeMs }, periodMs, signal }: SweepTurn,
		listed: readonly ListedSubscription[],
	): Promise<void> {
		const { store, serverClock, counted, expired } = this.options;

		await serverClock.sample();

		await store.sweep({
			topic,
			strategy,
			cutoffServerMs: serverClock.agoMs(maxAgeMs),
			periodMs,
			signal,
			counted,
			parkings: activeIn(listed, DeliveryMode.Competing).map(
				({ subscription, settings }) => ({
					subscription,
					cutoffServerMs: serverClock.agoMs(settings.parkingAgeMs),
				}),
			),
			expired,
		});
	}
}

function broadcastThresholds(
	listed: readonly ListedSubscription[],
): ReadonlyMap<string, number> {
	return new Map(
		activeIn(listed, DeliveryMode.Broadcast).map(
			({ subscription, settings }) => [
				subscription.key(),
				broadcastThresholdMs(settings.leaseMs),
			],
		),
	);
}

function activeIn(
	listed: readonly ListedSubscription[],
	delivery: DeliveryMode,
): readonly ActiveSubscription[] {
	return listed.flatMap(({ subscription, entry }) =>
		entry.state === "active" && entry.settings.delivery === delivery
			? [{ subscription, settings: entry.settings }]
			: [],
	);
}
