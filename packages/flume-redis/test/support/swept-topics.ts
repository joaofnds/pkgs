import { Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import {
	parkingStreamKey,
	redriveStreamKey,
	subscriptionIndexKey,
	sweepLockKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { instancePositionGroup } from "../../src/redis-position";
import { chargeOf } from "./charge-of";
import { InspectedServer } from "./inspected-server";
import { DEFAULT_NODES } from "./store-in-nodes";

const STORED_AT_MS = [1_000, 2_000, 3_000, 4_000, 5_000];
const ENTRIES_A_NODE = Number(DEFAULT_NODES["stream-node-max-entries"]);

export const FIRST_CHUNK_THAT_TRIMS = 2;
export const NODE_AND_A_HALF_MS = Array.from(
	{ length: 1.5 * ENTRIES_A_NODE },
	(_, index) => index + 1,
);

export interface GroupProgress {
	readonly read: number;
	readonly acknowledged: number;
}

export class SweptTopics {
	constructor(private readonly server: InspectedServer) {}

	store(
		topic: Topic,
		storedAtServerMs: readonly number[] = STORED_AT_MS,
	): Promise<string[]> {
		return this.server.streams.storeAt(topicStreamKey(topic), storedAtServerMs);
	}

	ids(topic: Topic): Promise<string[]> {
		return this.server.streams.ids(topicStreamKey(topic));
	}

	park(
		subscription: SubscriptionAddress,
		parkedAtMs: readonly number[] = STORED_AT_MS,
	): Promise<string[]> {
		return this.server.streams.storeAt(
			parkingStreamKey(subscription),
			parkedAtMs,
		);
	}

	parkedIds(subscription: SubscriptionAddress): Promise<string[]> {
		return this.server.streams.ids(parkingStreamKey(subscription));
	}

	async subscribe(
		subscription: SubscriptionAddress,
		progress: GroupProgress = { read: 0, acknowledged: 0 },
	): Promise<void> {
		await this.server.groupOf(subscription).create();
		await this.read(subscription, progress);
	}

	async read(
		subscription: SubscriptionAddress,
		{ read, acknowledged }: GroupProgress,
	): Promise<void> {
		if (read === 0) return;

		const group = this.server.groupOf(subscription);
		const ids = await group.read(read);

		if (acknowledged > 0) {
			await group.acknowledge(...ids.slice(0, acknowledged));
		}
	}

	async subscribeInstance(topic: Topic, instanceId: string): Promise<string> {
		const group = instancePositionGroup({
			subscription: chargeOf(topic),
			instanceId,
		});

		await this.server.client.xGroupCreate(topicStreamKey(topic), group, "0");

		return group;
	}

	async groupNames(topic: Topic): Promise<string[]> {
		const groups = await this.server.client.xInfoGroups(topicStreamKey(topic));
		return groups.map(({ name }) => String(name));
	}

	async redrive(topic: Topic): Promise<string> {
		const route = redriveStreamKey(chargeOf(topic));

		await this.server.client.sAdd(
			subscriptionIndexKey(topic),
			"billing:charge",
		);
		await this.server.streams.storeAt(route, [1_000, 2_000, 3_000]);

		return route;
	}

	async redriveAcknowledged(
		topic: Topic,
		acknowledged: number,
	): Promise<string> {
		const route = await this.redrive(topic);
		const group = this.server.redriveGroupOf(chargeOf(topic));

		await group.create();
		const delivered = await group.read(acknowledged);
		await group.acknowledge(...delivered);

		return route;
	}

	async periodPassed(topic: Topic): Promise<void> {
		await this.server.client.del(sweepLockKey(topic));
	}
}
