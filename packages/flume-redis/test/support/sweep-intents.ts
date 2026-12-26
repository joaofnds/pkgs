import { SystemClock, Topic } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import { groupName, sweepIntentKey } from "../../src/redis-keys";
import { InspectedServer } from "./inspected-server";

export class SweepIntents {
	constructor(private readonly server: InspectedServer) {}

	count(topic: Topic): Promise<number> {
		return this.server.client.xLen(sweepIntentKey(topic));
	}

	async write(topic: Topic): Promise<void> {
		await this.server.client.xAdd(sweepIntentKey(topic), "*", {
			trimmed: "topic",
		});
	}

	async writeAgo(
		topic: Topic,
		ageMs: number,
		{ times = 1 }: { readonly times?: number } = {},
	): Promise<void> {
		for (let intent = 0; intent < times; intent += 1) {
			await this.writeAged(topic, ageMs, { trimmed: "topic" });
		}
	}

	async writeParkingAgo(
		subscription: SubscriptionAddress,
		ageMs: number,
	): Promise<void> {
		await this.writeAged(subscription.topic, ageMs, {
			park: groupName(subscription),
		});
	}

	async untilDead(topic: Topic, periodMs: number): Promise<void> {
		const intents = await this.server.streams.ids(sweepIntentKey(topic));
		const lastAtMs = Math.max(...intents.map((id) => Number.parseInt(id, 10)));

		await pollUntil(
			"every intent is older than twice the period",
			async () => {
				const nowMs = await this.server.timeMs();
				return nowMs - 2 * periodMs > lastAtMs;
			},
			5_000,
			new SystemClock(),
		);
	}

	private async writeAged(
		topic: Topic,
		ageMs: number,
		intent: Record<string, string>,
	): Promise<void> {
		const nowMs = await this.server.timeMs();
		const writtenAtMs = nowMs - ageMs;

		await this.server.client.xAdd(
			sweepIntentKey(topic),
			`${writtenAtMs}-*`,
			intent,
		);
	}
}
