import { TimeoutError } from "@nats-io/transport-node";

/** A request to a server that fails its first `failures` sends, by default as one left unanswered does, and answers every later one. */
export class UnansweredRequests {
	sent = 0;

	constructor(
		private readonly failures: number,
		private readonly failure: Error = new TimeoutError(),
	) {}

	readonly send = async (): Promise<string> => {
		this.sent += 1;
		if (this.sent <= this.failures) throw this.failure;

		return "answer";
	};
}
