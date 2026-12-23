import { Pull, PullRequest, PullSource } from "../pull-source";
import { StubWaitingPull } from "./stub-waiting-pull";

export class ScriptedPulls implements PullSource {
	sent = 0;
	lookups = 0;
	private lookupFailure: unknown;
	private lookupsHeldUntil = Promise.resolve();

	constructor(
		readonly script: Pull[] = [],
		private readonly log: string[] = [],
		private readonly route = "topic",
		private readonly exhausted: () => Pull = () => new StubWaitingPull(),
	) {}

	failLookups(cause: unknown): void {
		this.lookupFailure = cause;
	}

	holdLookupsUntil(released: Promise<void>): void {
		this.lookupsHeldUntil = released;
	}

	pull({ batch }: PullRequest): Pull {
		this.sent++;
		this.log.push(`${this.route} ${batch}`);

		return this.script.shift() ?? this.exhausted();
	}

	async lookup(): Promise<unknown> {
		this.lookups++;
		await this.lookupsHeldUntil;

		if (this.lookupFailure !== undefined) throw this.lookupFailure;

		return {};
	}
}
