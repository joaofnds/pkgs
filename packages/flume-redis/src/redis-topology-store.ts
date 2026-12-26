import {
	Bytes,
	DeliveryMode,
	SubscriptionStart,
	Topic,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	BrokerResource,
	EntryAt,
	EntryReplacement,
	PositionResource,
	PresentPosition,
	PresentTopic,
	StoredEntry,
	Subscription,
	SubscriptionAddress,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { DeclaredStreams } from "./declared-streams";
import { RecordEntries } from "./record-entries";
import { RedisConnection } from "./redis-connection";
import {
	gapsKey,
	groupName,
	parkingStreamKey,
	redriveStreamKey,
	retainedStartsKey,
	sweepIntentKey,
	sweepLockKey,
	topicStreamKey,
} from "./redis-keys";
import { maybeInstancePositionOfGroup, positionOf } from "./redis-position";
import { RedisTransactions } from "./redis-transactions";
import { serverTimeMs } from "./server-time";
import { destroyGroup, groupsOf } from "./stream-groups";
import { topologyRead, topologyWrite } from "./topology-refusal";

const PRESENT: PresentTopic & PresentPosition = Object.freeze({
	kind: "present",
	settings: [],
});

export class RedisTopologyStore implements TopologyStore {
	readonly capsTopicBytes = false;
	readonly capsTopicEntries = false;
	private readonly entries: RecordEntries;
	private readonly streams: DeclaredStreams;

	constructor(
		private readonly control: RedisConnection,
		transactions: RedisTransactions,
		private readonly instanceId: string,
	) {
		this.entries = new RecordEntries(control, transactions);
		this.streams = new DeclaredStreams(control);
	}

	serverTime(): Promise<number> {
		return topologyRead(this.control, () => serverTimeMs(this.control));
	}

	topicLength(topic: Topic): Promise<number> {
		return topologyRead(this.control, () =>
			this.control.xLen(topicStreamKey(topic)),
		);
	}

	readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		return this.entries.read(address);
	}

	createEntry(address: TopologyEntryAddress, entryAt: EntryAt): Promise<Bytes> {
		return this.entries.createIfAbsent(address, entryAt);
	}

	replaceEntry(
		address: TopologyEntryAddress,
		replacement: EntryReplacement,
	): Promise<boolean> {
		return this.entries.replace(address, replacement);
	}

	listSubscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]> {
		return this.entries.subscriptionsOf(topic);
	}

	async inspectTopic({ topic }: TopicDeclaration): Promise<BrokerResource> {
		const present = await topologyRead(this.control, () =>
			this.streams.has(topicStreamKey(topic)),
		);
		if (present) return PRESENT;

		return { kind: "absent" };
	}

	async createTopic({ topic }: TopicDeclaration): Promise<PresentTopic> {
		await topologyWrite(this.control, () =>
			this.streams.create(topicStreamKey(topic)),
		);
		return PRESENT;
	}

	async reconcileTopic(): Promise<void> {}

	async reconcilePosition(): Promise<void> {}

	inspectPosition(subscription: Subscription): Promise<PositionResource> {
		return topologyRead(this.control, () =>
			subscription.delivery === DeliveryMode.Broadcast
				? this.inspectBroadcastPosition(subscription)
				: this.inspectCompetingPosition(subscription),
		);
	}

	async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		await topologyWrite(this.control, async () => {
			try {
				await this.createPositionAt(subscription, start);
			} catch (cause) {
				if (await this.streams.has(topicStreamKey(subscription.topic))) {
					throw cause;
				}

				throw new TopologyLostError({ lost: ["messages"], cause });
			}
		});
		return PRESENT;
	}

	deletePosition(subscription: SubscriptionAddress): Promise<void> {
		return topologyWrite(this.control, async () => {
			const stream = topicStreamKey(subscription.topic);

			for (const group of await this.positionGroups(subscription)) {
				await destroyGroup(this.control, { stream, group });
			}

			await this.control.unlink([
				parkingStreamKey(subscription),
				redriveStreamKey(subscription),
			]);
		});
	}

	async deleteTopic(topic: Topic): Promise<void> {
		await topologyWrite(this.control, () =>
			this.control.unlink([
				topicStreamKey(topic),
				retainedStartsKey(topic),
				gapsKey(topic),
				sweepIntentKey(topic),
				sweepLockKey(topic),
			]),
		);
	}

	private async inspectCompetingPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const reads = await this.canRead(subscription);
		const parks = await this.streams.has(parkingStreamKey(subscription));

		if (reads && parks) return PRESENT;

		if (reads) return { kind: "absent", lost: ["parking"] };

		if (parks) return { kind: "absent", lost: ["messages"] };

		return { kind: "absent", lost: ["messages", "parking"] };
	}

	private async inspectBroadcastPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const stream = topicStreamKey(subscription.topic);
		const position = positionOf(subscription, this.instanceId);
		if (await this.streams.hasGroup({ stream, group: position.group })) {
			return PRESENT;
		}

		return { kind: "absent", lost: ["messages"] };
	}

	private async canRead(subscription: Subscription): Promise<boolean> {
		const group = groupName(subscription);
		const stream = topicStreamKey(subscription.topic);
		const exists = await this.streams.hasGroup({ stream, group });
		if (!exists) return false;

		return this.streams.hasGroup({
			stream: redriveStreamKey(subscription),
			group,
		});
	}

	private async createPositionAt(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		const stream = topicStreamKey(subscription.topic);
		const position = positionOf(subscription, this.instanceId);

		if (subscription.delivery === DeliveryMode.Broadcast) {
			return this.streams.createGroup({ stream, group: position.group }, "$");
		}

		if (start === "retained") {
			await this.streams.createRetainedGroup(subscription);
		} else {
			await this.streams.createGroup({ stream, group: position.group }, "$");
		}

		const redrive = redriveStreamKey(subscription);

		await this.streams.create(parkingStreamKey(subscription));
		await this.streams.create(redrive);
		await this.streams.createGroup(
			{ stream: redrive, group: position.group },
			"0",
		);
	}

	private async positionGroups(
		subscription: SubscriptionAddress,
	): Promise<string[]> {
		const groups = await groupsOf(
			this.control,
			topicStreamKey(subscription.topic),
		);
		const instanceGroups = groups
			.map(({ name }) => String(name))
			.filter(
				(group) =>
					maybeInstancePositionOfGroup(
						subscription.topic,
						group,
					)?.subscription.key() === subscription.key(),
			);

		return [groupName(subscription), ...instanceGroups];
	}
}
