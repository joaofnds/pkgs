import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { RedisArgument, RESP_TYPES } from "redis";

import { RedisClient } from "./redis-client";

export class StreamInspector {
	constructor(private readonly client: RedisClient) {}

	async ids(stream: string): Promise<string[]> {
		const entries = await this.client.xRange(stream, "-", "+");
		return (entries ?? []).map(({ id }) => id);
	}

	async messages(stream: string): Promise<Record<string, string>[]> {
		const entries = await this.client.xRange(stream, "-", "+");
		return (entries ?? []).map(({ message }) => ({ ...message }));
	}

	async frames(stream: string): Promise<Record<string, Buffer>[]> {
		const entries = await this.client
			.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
			.xRange(stream, "-", "+");
		return (entries ?? []).map(({ message }) => message);
	}

	async untilEmpty(stream: string): Promise<void> {
		await pollUntil(
			`${stream} is empty`,
			async () => {
				const length = await this.client.xLen(stream);
				return length === 0;
			},
			5_000,
			new SystemClock(),
		);
	}

	async storeAt(
		stream: string,
		storedAtServerMs: readonly number[],
	): Promise<string[]> {
		const ids: string[] = [];

		for (const ms of storedAtServerMs) {
			ids.push(
				await this.client.xAdd(stream, `${ms}-0`, { envelope: `${ms}` }),
			);
		}

		return ids;
	}

	async appendEntry(
		stream: string,
		fields: readonly RedisArgument[],
	): Promise<void> {
		await this.client.sendCommand(["XADD", stream, "*", ...fields]);
	}

	async append(stream: string, count: number): Promise<string[]> {
		const ids: string[] = [];

		for (let index = 0; index < count; index += 1) {
			ids.push(await this.client.xAdd(stream, "*", { envelope: `${index}` }));
		}

		return ids;
	}
}
