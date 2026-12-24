import { FakeClock } from "@joaofnds/flume/testing";

export class FailingRequests {
	private readonly clock: FakeClock;
	private readonly failure: Error;
	private readonly takesMs: number;
	private readonly failures: number;
	private readonly madeAtMs: number;
	readonly sentAfterMs: number[] = [];

	constructor(props: {
		readonly clock: FakeClock;
		readonly failure: Error;
		readonly takesMs?: number;
		readonly failures?: number;
	}) {
		this.clock = props.clock;
		this.madeAtMs = props.clock.monotonicNow();
		this.failure = props.failure;
		this.takesMs = props.takesMs ?? 0;
		this.failures = props.failures ?? Number.POSITIVE_INFINITY;
	}

	readonly send = async (): Promise<string> => {
		this.sentAfterMs.push(this.clock.monotonicNow() - this.madeAtMs);

		if (this.sentAfterMs.length > this.failures) return "answer";

		this.clock.advance(this.takesMs);
		throw this.failure;
	};

	readonly confirm = async (): Promise<void> => {
		await this.send();
	};
}
