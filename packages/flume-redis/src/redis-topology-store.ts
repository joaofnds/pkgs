import {
	BrokerResource,
	Bytes,
	DeliveryMode,
	EntryReplacement,
	PositionResource,
	StoredEntry,
	Subscription,
	SubscriptionAddress,
	SubscriptionStart,
	Topic,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyLostError,
	TopologyReadRefusedError,
	TopologyStore,
} from "@joaofnds/flume";
import { MultiErrorReply, RESP_TYPES, WatchError } from "redis";
import { readStoredEntry } from "./read-stored-entry";
import {
	groupsOf,
	isErrorCode,
	RedisConnection,
	refusedForMemory,
} from "./redis-connection";
import {
	gapsKey,
	groupName,
	parkingStreamKey,
	redriveStreamKey,
	retainedStartsKey,
	subscriptionEntryKey,
	subscriptionIndexKey,
	subscriptionOfGroup,
	sweepIntentKey,
	sweepLockKey,
	topicEntryKey,
	topicStreamKey,
} from "./redis-keys";
import { instancePositionOfGroup, positionOf } from "./redis-position";
import { RedisTransactions } from "./redis-transactions";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };
const ABSENT: BrokerResource = { kind: "absent" };
const PRESENT: BrokerResource = { kind: "present", settings: [] };

/** A consumer group, named by its stream and its own name. */
interface StreamGroup {
	readonly stream: string;
	readonly group: string;
}

export class RedisTopologyStore implements TopologyStore {
	readonly capsTopicBytes = false;
	readonly capsTopicEntries = false;

	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: RedisTransactions,
		private readonly instanceId: string,
	) {}

	async serverTime(): Promise<number> {
		const [seconds, micros] = await this.control.time();
		return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		if (!this.control.isReady)
			throw new TopologyReadRefusedError("disconnected");

		return readStoredEntry(this.control, entryKey(address));
	}

	async topicLength(topic: Topic): Promise<number> {
		if (!this.control.isReady)
			throw new TopologyReadRefusedError("disconnected");

		return this.control.xLen(topicStreamKey(topic)).catch((cause: unknown) => {
			if (isErrorCode(cause, "NOPERM"))
				throw new TopologyReadRefusedError("permission", cause);
			throw cause;
		});
	}

	async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		await refusedForMemory(() => this.putEntry(address, entry));
	}

	private async putEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		if (address.kind === "subscription") await this.index(address.subscription);

		const key = entryKey(address);
		if ((await this.control.exists(key)) === 1) return;

		await this.transactions.run((connection) =>
			connection.set(key, asBuffer(entry), { condition: "NX" }),
		);
	}

	replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		return refusedForMemory(() => this.swapEntry(address, { current, next }));
	}

	private swapEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const key = entryKey(address);

		return this.transactions.run(async (connection) => {
			await connection.watch(key);
			const stored = await connection.withTypeMapping(BINARY_REPLIES).get(key);
			if (stored === null || !stored.equals(current)) return false;

			try {
				await connection.multi().set(key, asBuffer(next)).exec();
				return true;
			} catch (cause) {
				if (cause instanceof WatchError) return false;
				throw cause;
			}
		});
	}

	async inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		const present = await this.streamPresent(topicStreamKey(declaration.topic));
		return present ? PRESENT : ABSENT;
	}

	async createTopic(declaration: TopicDeclaration): Promise<void> {
		await refusedForMemory(() =>
			this.createStream(topicStreamKey(declaration.topic)),
		);
	}

	async reconcileTopic(): Promise<void> {}

	async reconcilePosition(): Promise<void> {}

	async inspectPosition(subscription: Subscription): Promise<PositionResource> {
		if (subscription.delivery === DeliveryMode.Broadcast)
			return this.inspectBroadcastPosition(subscription);

		const reading = await this.readingPresent(subscription);
		const parking = await this.streamPresent(parkingStreamKey(subscription));
		if (!reading)
			return {
				kind: "absent",
				lost: parking ? ["messages"] : ["messages", "parking"],
			};
		if (!parking) return { kind: "absent", lost: ["parking"] };

		return { kind: "present", settings: [] };
	}

	private async inspectBroadcastPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const stream = topicStreamKey(subscription.topic);
		const { group } = positionOf(subscription, this.instanceId);
		if (
			(await this.streamPresent(stream)) &&
			(await this.groupPresent({ stream, group }))
		)
			return { kind: "present", settings: [] };

		return { kind: "absent", lost: ["messages"] };
	}

	/** Whether the subscription's groups on its topic stream and its redrive stream both exist. */
	private async readingPresent(subscription: Subscription): Promise<boolean> {
		const stream = topicStreamKey(subscription.topic);
		if (!(await this.streamPresent(stream))) return false;
		if (!(await this.groupPresent({ stream, group: groupName(subscription) })))
			return false;

		const redrive = redriveStreamKey(subscription);
		if (!(await this.streamPresent(redrive))) return false;

		return this.groupPresent({
			stream: redrive,
			group: groupName(subscription),
		});
	}

	private async groupPresent({ stream, group }: StreamGroup): Promise<boolean> {
		const groups = await groupsOf(this.control, stream);
		return groups.some(({ name }) => name === group);
	}

	async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		await refusedForMemory(() => this.createGroupAt(subscription, start));
	}

	private async createGroupAt(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		const stream = topicStreamKey(subscription.topic);
		try {
			if (subscription.delivery === DeliveryMode.Broadcast)
				await this.createGroup(
					{ stream, group: positionOf(subscription, this.instanceId).group },
					"$",
				);
			else await this.createCompetingResources(subscription, stream, start);
		} catch (cause) {
			if (!(await this.streamPresent(stream)))
				throw new TopologyLostError(cause);

			throw cause;
		}
	}

	private async createCompetingResources(
		subscription: Subscription,
		stream: string,
		start: SubscriptionStart,
	): Promise<void> {
		if (start === "retained") await this.createRetainedGroup(subscription);
		else
			await this.createGroup({ stream, group: groupName(subscription) }, "$");
		await this.createStream(parkingStreamKey(subscription));
		await this.createRedriveRoute(subscription);
	}

	private async createRedriveRoute(subscription: Subscription): Promise<void> {
		const redrive = redriveStreamKey(subscription);
		await this.createStream(redrive);
		await this.createGroup(
			{ stream: redrive, group: groupName(subscription) },
			"0",
		);
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		const stream = topicStreamKey(subscription.topic);
		for (const group of await this.positionGroups(subscription))
			try {
				await this.control.xGroupDestroy(stream, group);
			} catch (cause) {
				if (await this.streamPresent(stream)) throw cause;
			}

		await this.control.unlink([
			parkingStreamKey(subscription),
			redriveStreamKey(subscription),
		]);
	}

	async listSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionAddress[]> {
		const groups = await this.control.sMembers(subscriptionIndexKey(topic));

		return groups.flatMap((group) => subscriptionOfGroup(topic, group) ?? []);
	}

	async deleteTopic(topic: Topic): Promise<void> {
		await this.control.unlink([
			topicStreamKey(topic),
			subscriptionIndexKey(topic),
			retainedStartsKey(topic),
			gapsKey(topic),
			sweepIntentKey(topic),
			sweepLockKey(topic),
		]);
	}

	private async createStream(key: string): Promise<void> {
		try {
			await this.control.xAdd(
				key,
				"0-1",
				{ flume: "declared" },
				{ TRIM: { strategy: "MAXLEN", strategyModifier: "=", threshold: 0 } },
			);
		} catch (cause) {
			const type = await this.control.type(key);
			if (type === "none") throw cause;
			if (type !== "stream")
				throw new UnexpectedRedisTypeError({ key, type, cause });
		}
	}

	private async createGroup(
		{ stream, group }: StreamGroup,
		start: "$" | "0",
	): Promise<void> {
		try {
			await this.control.xGroupCreate(stream, group, start);
		} catch (cause) {
			if (!isErrorCode(cause, "BUSYGROUP")) throw cause;
		}
	}

	private async createRetainedGroup(subscription: Subscription): Promise<void> {
		try {
			await this.control
				.multi()
				.xGroupCreate(
					topicStreamKey(subscription.topic),
					groupName(subscription),
					"0",
				)
				.incr(retainedStartsKey(subscription.topic))
				.exec();
		} catch (cause) {
			if (!onlyBusyGroup(cause)) throw cause;
		}
	}

	private async index(subscription: SubscriptionAddress): Promise<void> {
		const index = subscriptionIndexKey(subscription.topic);
		const member = groupName(subscription);
		if ((await this.control.sIsMember(index, member)) === 1) return;

		await this.control.sAdd(index, member);
	}

	/** The subscription's competing group and the broadcast group of each instance that reads it, whether or not that instance still runs. */
	private async positionGroups(
		subscription: SubscriptionAddress,
	): Promise<string[]> {
		const { topic } = subscription;
		const groups = await groupsOf(this.control, topicStreamKey(topic));
		const instanceGroups = groups
			.map(({ name }) => String(name))
			.filter(
				(group) =>
					instancePositionOfGroup(topic, group)?.subscription.key() ===
					subscription.key(),
			);

		return [groupName(subscription), ...instanceGroups];
	}

	private async streamPresent(key: string): Promise<boolean> {
		const type = await this.control.type(key);
		if (type === "none") return false;
		if (type !== "stream") throw new UnexpectedRedisTypeError({ key, type });

		return true;
	}
}

function entryKey(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntryKey(address.topic);

	return subscriptionEntryKey(address.subscription);
}

function asBuffer(bytes: Bytes): Buffer {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function onlyBusyGroup(error: unknown): boolean {
	return (
		error instanceof MultiErrorReply &&
		[...error.errors()].every((reply) => isErrorCode(reply, "BUSYGROUP"))
	);
}
