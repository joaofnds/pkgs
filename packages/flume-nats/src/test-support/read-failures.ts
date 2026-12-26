import { SystemClock } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { RunningConsumer } from "@joaofnds/flume/adapter";

const systemClock = new SystemClock();

export class ReadFailures {
	readonly causes: unknown[] = [];

	constructor(consumer: RunningConsumer) {
		consumer.lifetime.observeReadFailures((cause) => this.causes.push(cause));
	}

	first(withinMs: number): Promise<void> {
		return pollUntil(
			"a failed read is reported",
			() => this.causes.length > 0,
			withinMs,
			systemClock,
		);
	}
}
