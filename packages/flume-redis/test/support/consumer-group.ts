import { SubscriptionAddress } from "@joaofnds/flume/adapter";
import { DEFAULT_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import {
	groupName,
	redriveStreamKey,
	topicStreamKey,
} from "../../src/redis-keys";
import { RedisClient } from "./redis-client";

type PendingEntries = Awaited<ReturnType<RedisClient["xPendingRange"]>>;

const CONSUMER = "competing";

export class ConsumerGroup {
	private readonly client: RedisClient;
	private readonly stream: string;
	private readonly name: string;

	private constructor(props: {
		readonly client: RedisClient;
		readonly stream: string;
		readonly name: string;
	}) {
		this.client = props.client;
		this.stream = props.stream;
		this.name = props.name;
	}

	static onTopic(
		client: RedisClient,
		subscription: SubscriptionAddress,
	): ConsumerGroup {
		return new ConsumerGroup({
			client,
			stream: topicStreamKey(subscription.topic),
			name: groupName(subscription),
		});
	}

	static onRedrive(
		client: RedisClient,
		subscription: SubscriptionAddress,
	): ConsumerGroup {
		return new ConsumerGroup({
			client,
			stream: redriveStreamKey(subscription),
			name: groupName(subscription),
		});
	}

	async create(from = "0"): Promise<void> {
		await this.client.xGroupCreate(this.stream, this.name, from);
	}

	async destroy(): Promise<void> {
		await this.client.xGroupDestroy(this.stream, this.name);
	}

	async skipToEnd(): Promise<void> {
		await this.destroy();
		await this.create("$");
	}

	async read(count: number): Promise<string[]> {
		const reply = await this.client.xReadGroup(
			this.name,
			CONSUMER,
			{ key: this.stream, id: ">" },
			{ COUNT: count },
		);
		return (reply ?? []).flatMap(({ messages }) =>
			messages.map(({ id }: { readonly id: string }) => id),
		);
	}

	async readAndLeaveIdle(): Promise<string> {
		const [id] = await this.read(1);
		if (id === undefined) throw new Error(`nothing read on ${this.stream}`);

		await this.leaveIdle(id);

		return id;
	}

	async acknowledge(...ids: string[]): Promise<void> {
		await this.client.xAck(this.stream, this.name, ids);
	}

	async leaveIdle(id: string): Promise<void> {
		await this.client.xClaimJustId(this.stream, this.name, CONSUMER, 0, id, {
			IDLE: DEFAULT_LEASE_MS,
		});
	}

	async claim(
		id: string,
		{
			by = CONSUMER,
			idleMs = 0,
		}: { readonly by?: string; readonly idleMs?: number } = {},
	): Promise<void> {
		await this.client.xClaim(this.stream, this.name, by, 0, id, {
			IDLE: idleMs,
		});
	}

	async pendingCount(): Promise<number> {
		const summary = await this.client.xPending(this.stream, this.name);
		return summary.pending;
	}

	async lag(): Promise<number | "unknown"> {
		const groups = await this.client.xInfoGroups(this.stream);
		const group = groups.find(({ name }) => String(name) === this.name);
		if (group === undefined) {
			throw new Error(`${this.stream} has no group ${this.name}`);
		}

		return group.lag ?? "unknown";
	}

	pendingEntries(id: string): Promise<PendingEntries> {
		return this.client.xPendingRange(this.stream, this.name, id, id, 1);
	}

	async pendingEntry(id: string): Promise<PendingEntries[number]> {
		const [entry] = await this.pendingEntries(id);
		if (entry === undefined) {
			throw new Error(`${this.name} holds no pending ${id}`);
		}

		return entry;
	}

	async deliveryCounts(id: string): Promise<number[]> {
		const entries = await this.pendingEntries(id);
		return entries.map(({ deliveriesCounter }) => deliveriesCounter);
	}
}
