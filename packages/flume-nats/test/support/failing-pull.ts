import { SystemClock } from "@joaofnds/flume";
import { pollUntil, rejectionOf } from "@joaofnds/flume-test-support";

import { Pull } from "../../src/pull-source";
import { deliveredBodies } from "./delivered-bodies";

const systemClock = new SystemClock();

export class FailingPull {
	readonly failure: Promise<unknown>;
	private readonly arrived: string[] = [];
	private failed = false;

	constructor(pull: Pull) {
		this.failure = rejectionOf(deliveredBodies(pull, this.arrived)).finally(
			() => {
				this.failed = true;
			},
		);
	}

	get ended(): boolean {
		return this.failed;
	}

	arrivedMessages(count: number): Promise<void> {
		return pollUntil(
			`message ${count} arrives`,
			() => this.arrived.length === count,
			5_000,
			systemClock,
		);
	}
}
