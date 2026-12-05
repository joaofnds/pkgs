import {
	BrokerResource,
	Bytes,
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
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { MultiErrorReply, RESP_TYPES, WatchError } from "redis";
import { isErrorCode, RedisConnection } from "./redis-connection";
import {
	groupName,
	parkingStreamKey,
	retainedStartsKey,
	subscriptionEntryKey,
	subscriptionIndexKey,
	subscriptionOfGroup,
	topicEntryKey,
	topicStreamKey,
} from "./redis-keys";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };
const ABSENT: BrokerResource = { kind: "absent" };
const PRESENT: BrokerResource = { kind: "present", settings: [] };
const KEY_OF_ANOTHER_TYPE = Buffer.alloc(0);

export class RedisTopologyStore implements TopologyStore {
	constructor(
		private readonly control: RedisConnection,
		private readonly transaction: RedisConnection,
	) {}

	async serverTime(): Promise<number> {
		const [seconds, micros] = await this.control.time();
		return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		if (!this.control.isReady)
			throw new TopologyReadRefusedError("disconnected");

		const bytes = await this.control
			.withTypeMapping(BINARY_REPLIES)
			.get(entryKey(address))
			.catch((cause: unknown) => {
				if (isErrorCode(cause, "WRONGTYPE")) return KEY_OF_ANOTHER_TYPE;
				if (isErrorCode(cause, "NOPERM"))
					throw new TopologyReadRefusedError("permission", cause);
				throw cause;
			});
		if (bytes === null) return { kind: "absent" };

		return { kind: "present", bytes };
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

		await this.transaction.set(key, asBuffer(entry), { condition: "NX" });
	}

	replaceEntry(
		address: TopologyEntryAddress,
		current: Bytes,
		next: Bytes,
	): Promise<boolean> {
		return refusedForMemory(() => this.swapEntry(address, current, next));
	}

	private async swapEntry(
		address: TopologyEntryAddress,
		current: Bytes,
		next: Bytes,
	): Promise<boolean> {
		const key = entryKey(address);
		await this.transaction.watch(key);

		const stored = await this.transaction
			.withTypeMapping(BINARY_REPLIES)
			.get(key)
			.catch(async (cause: unknown) => {
				await this.transaction.unwatch().catch(() => {});
				throw cause;
			});
		if (stored === null || !stored.equals(current)) {
			await this.transaction.unwatch();
			return false;
		}

		try {
			await this.transaction.multi().set(key, asBuffer(next)).exec();
			return true;
		} catch (cause) {
			if (cause instanceof WatchError) return false;
			throw cause;
		}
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

	async inspectPosition(subscription: Subscription): Promise<PositionResource> {
		const stream = topicStreamKey(subscription.topic);
		if (!(await this.streamPresent(stream))) return ABSENT;

		const groups = await this.control.xInfoGroups(stream);
		const name = groupName(subscription);
		if (!groups.some((group) => group.name === name)) return ABSENT;

		const parking = await this.streamPresent(parkingStreamKey(subscription));
		return parking ? PRESENT : ABSENT;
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
			if (start === "retained") await this.createRetainedGroup(subscription);
			else await this.createGroup(stream, groupName(subscription));
			await this.createStream(parkingStreamKey(subscription));
		} catch (cause) {
			if (!(await this.streamPresent(stream)))
				throw new TopologyLostError(cause);

			throw cause;
		}
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		const stream = topicStreamKey(subscription.topic);
		try {
			await this.control.xGroupDestroy(stream, groupName(subscription));
		} catch (cause) {
			if (await this.streamPresent(stream)) throw cause;
		}

		await this.control.del(parkingStreamKey(subscription));
	}

	async listSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionAddress[]> {
		const groups = await this.control.sMembers(subscriptionIndexKey(topic));

		return groups.flatMap((group) => subscriptionOfGroup(topic, group) ?? []);
	}

	async deleteTopic(topic: Topic): Promise<void> {
		await this.control.del([
			topicStreamKey(topic),
			subscriptionIndexKey(topic),
			retainedStartsKey(topic),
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
				throw new UnexpectedRedisTypeError(key, type, cause);
		}
	}

	private async createGroup(stream: string, group: string): Promise<void> {
		try {
			await this.control.xGroupCreate(stream, group, "$");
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

	private async streamPresent(key: string): Promise<boolean> {
		const type = await this.control.type(key);
		if (type === "none") return false;
		if (type !== "stream") throw new UnexpectedRedisTypeError(key, type);

		return true;
	}
}

function entryKey(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntryKey(address.topic);

	return subscriptionEntryKey(address.subscription);
}

async function refusedForMemory<T>(write: () => Promise<T>): Promise<T> {
	try {
		return await write();
	} catch (cause) {
		if (isErrorCode(cause, "OOM"))
			throw new TopologyWriteRefusedError("memory", cause);
		throw cause;
	}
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
