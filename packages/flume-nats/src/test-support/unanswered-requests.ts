import { FakeClock } from "@joaofnds/flume/testing";

export class UnansweredRequests {
	private readonly clock: FakeClock;
	private readonly failure: Error;
	private readonly takesMs: number;
	private readonly failures: number;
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
