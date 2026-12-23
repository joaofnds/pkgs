import { Pull, PullRequest, PullSource } from "../nats-consumer";
import { WaitingPull } from "./waiting-pull";

/** Answers each pull with the next of its script, then with what `exhausted` gives. */
export class ScriptedPulls implements PullSource {
	sent = 0;
	lookupFailure: unknown;
	lookups = 0;
	beforeLookup = Promise.resolve();

	constructor(
		readonly script: Pull[] = [],
		private readonly log: string[] = [],
		private readonly route = "topic",
		private readonly exhausted: () => Pull = () => new WaitingPull(),
	) {}

	pull({ batch }: PullRequest): Pull {
		this.sent++;
		this.log.push(`${this.route} ${batch}`);
		return this.script.shift() ?? this.exhausted();
	}

	async lookup(): Promise<unknown> {
		this.lookups++;
		await this.beforeLookup;
		if (this.lookupFailure !== undefined) throw this.lookupFailure;
		return {};
	}
}
