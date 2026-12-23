import {
	Bytes,
	EntryAt,
	EntryReplacement,
	StoredEntry,
	SubscriptionAddress,
	Topic,
	TopologyEntryAddress,
} from "@joaofnds/flume";
import { RESP_TYPES, WatchError } from "redis";
import { asBuffer } from "./as-buffer";
import { readStoredEntry } from "./read-stored-entry";
import { RedisConnection } from "./redis-connection";
import {
	groupName,
	subscriptionEntryKey,
	subscriptionIndexKey,
	subscriptionOfGroup,
	topicEntryKey,
} from "./redis-keys";
import { RedisTransactions } from "./redis-transactions";
import { serverTimeMs } from "./server-time";
import { topologyRead, topologyWrite } from "./topology-refusal";

const BINARY_REPLIES = { [RESP_TYPES.BLOB_STRING]: Buffer };

export class RecordEntries {
	constructor(
		private readonly control: RedisConnection,
		private readonly transactions: RedisTransactions,
	) {}

	read(address: TopologyEntryAddress): Promise<StoredEntry> {
		return topologyRead(this.control, () =>
			readStoredEntry(this.control, entryKey(address)),
		);
	}

	createIfAbsent(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		const key = entryKey(address);

		return topologyWrite(this.control, async () => {
			if (address.kind === "subscription")
				await this.index(address.subscription);

			const stored = await readStoredEntry(this.control, key);
			if (stored.kind === "present") return stored.bytes;

			return this.putIfAbsent(key, entryAt(await serverTimeMs(this.control)));
		});
	}

	replace(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const key = entryKey(address);

		return topologyWrite(this.transactions, () =>
			this.transactions.run(async (connection) => {
				await connection.watch(key);

				const stored = await connection
					.withTypeMapping(BINARY_REPLIES)
					.get(key);
				if (stored === null || !stored.equals(current)) return false;

				return setUnlessChanged(connection, key, next);
			}),
		);
	}

	async subscriptionsOf(topic: Topic): Promise<readonly SubscriptionAddress[]> {
		const groups = await topologyRead(this.control, () =>
			this.control.sMembers(subscriptionIndexKey(topic)),
		);

		return groups.flatMap((group) => subscriptionOfGroup(topic, group) ?? []);
	}

	private async index(subscription: SubscriptionAddress): Promise<void> {
		const index = subscriptionIndexKey(subscription.topic);
		const member = groupName(subscription);
		if ((await this.control.sIsMember(index, member)) === 1) return;

		await this.control.sAdd(index, member);
	}

	private async putIfAbsent(key: string, entry: Bytes): Promise<Bytes> {
		const earlier = await this.control
			.withTypeMapping(BINARY_REPLIES)
			.set(key, asBuffer(entry), { condition: "NX", GET: true });

		return Buffer.isBuffer(earlier) ? earlier : entry;
	}
}

function entryKey(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntryKey(address.topic);

	return subscriptionEntryKey(address.subscription);
}

async function setUnlessChanged(
	watching: RedisConnection,
	key: string,
	next: Bytes,
): Promise<boolean> {
	try {
		await watching.multi().set(key, asBuffer(next)).exec();

		return true;
	} catch (cause) {
		if (cause instanceof WatchError) return false;

		throw cause;
	}
}
