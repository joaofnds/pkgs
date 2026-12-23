import { Subscription } from "@joaofnds/flume";
import { MultiErrorReply } from "redis";
import { RedisConnection } from "./redis-connection";
import { groupName, retainedStartsKey, topicStreamKey } from "./redis-keys";
import { isErrorCode } from "./reply-codes";
import { groupsOf } from "./stream-groups";
import { UnexpectedRedisTypeError } from "./unexpected-redis-type-error";

export interface StreamGroup {
	readonly stream: string;
	readonly group: string;
}

export class DeclaredStreams {
	constructor(private readonly control: RedisConnection) {}

	async has(key: string): Promise<boolean> {
		const type = await this.control.type(key);
		if (type === "none") return false;

		if (type !== "stream") throw new UnexpectedRedisTypeError({ key, type });

		return true;
	}

	async hasGroup({ stream, group }: StreamGroup): Promise<boolean> {
		if (!(await this.has(stream))) return false;

		const groups = await groupsOf(this.control, stream);

		return groups.some(({ name }) => name === group);
	}

	async create(key: string): Promise<void> {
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

	async createGroup(
		{ stream, group }: StreamGroup,
		start: "$" | "0",
	): Promise<void> {
		try {
			await this.control.xGroupCreate(stream, group, start);
		} catch (cause) {
			if (!isErrorCode(cause, "BUSYGROUP")) throw cause;
		}
	}

	async createRetainedGroup(subscription: Subscription): Promise<void> {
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
}

function onlyBusyGroup(error: unknown): boolean {
	return (
		error instanceof MultiErrorReply &&
		[...error.errors()].every((reply) => isErrorCode(reply, "BUSYGROUP"))
	);
}
