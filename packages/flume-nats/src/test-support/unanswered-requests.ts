import { FakeClock } from "@joaofnds/flume/testing";

/** A request to a cluster that fails its first `failures` sends with `failure`, each after `takesMs`, and answers every later one. */
export class UnansweredRequests {
	private readonly clock: FakeClock;
	private readonly failure: Error;
	private readonly takesMs: number;
	private readonly failures: number;
	/** When each send began, in ms on the clock. */
	readonly sentAt: number[] = [];

	constructor(props: {
		readonly clock: FakeClock;
		readonly failure: Error;
		readonly takesMs?: number;
		readonly failures?: number;
	}) {
		this.clock = props.clock;
		this.failure = props.failure;
		this.takesMs = props.takesMs ?? 0;
		this.failures = props.failures ?? Number.POSITIVE_INFINITY;
	}

	readonly send = async (): Promise<string> => {
		this.sentAt.push(this.clock.monotonicNow());
		if (this.sentAt.length > this.failures) return "answer";

		this.clock.advance(this.takesMs);
		throw this.failure;
	};

	readonly confirm = async (): Promise<void> => {
		await this.send();
	};
}
