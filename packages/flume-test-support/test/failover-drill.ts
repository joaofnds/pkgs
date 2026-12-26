import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import {
	FailoverControls,
	FailoverEvidence,
	failoverScenario,
} from "../src/failover-scenario";
import { rejectionOf } from "../src/rejection-of";
import { runOnClock } from "../src/run-on-clock";
import { serverFailoverControls } from "./server-failover-controls";

export class FailoverDrill {
	readonly controls: FailoverControls;
	replicationStops = 0;
	failovers = 0;
	resumes = 0;
	private readonly clock: FakeClock;

	constructor(
		server: FakeServer,
		clock: FakeClock,
		options?: { readonly handBackAfterMs?: number },
	) {
		const controls = serverFailoverControls(server, clock, options);

		this.clock = clock;
		this.controls = {
			...controls,
			stopReplication: async () => {
				await controls.stopReplication();
				this.replicationStops += 1;
			},
			failover: async () => {
				await controls.failover();
				this.failovers += 1;
			},
			resumeHolder: async () => {
				await controls.resumeHolder();
				this.resumes += 1;
			},
		};
	}

	get failedOver(): boolean {
		return this.failovers > 0;
	}

	get stopsReplicating(): boolean {
		return this.replicationStops > 0;
	}

	run(changes: Partial<FailoverControls> = {}): Promise<FailoverEvidence> {
		return runOnClock(
			this.clock,
			failoverScenario({ ...this.controls, ...changes }),
		);
	}

	failureOf(changes: Partial<FailoverControls> = {}): Promise<unknown> {
		return rejectionOf(this.run(changes));
	}
}
