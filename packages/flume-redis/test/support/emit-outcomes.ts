import { Flume } from "@joaofnds/flume";
import { outcomeOf } from "@joaofnds/flume-test-support";

import { RedisClient } from "./redis-client";

export class EmitOutcomes {
	readonly outcomes = new Set<string>();

	constructor(
		private readonly flume: Flume,
		private readonly topic: string,
	) {}

	async emit(): Promise<void> {
		this.outcomes.add(await outcomeOf(this.flume.emit(this.topic, 1)));
	}

	async emitWhileLoading(client: RedisClient): Promise<void> {
		while (/^loading:1\r?$/m.test(await client.info("persistence"))) {
			await this.emit();
		}
	}
}
