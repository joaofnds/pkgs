import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import {
	FaultUnderLoadControls,
	FaultUnderLoadEvidence,
	faultUnderLoadScenario,
} from "../src/fault-under-load-scenario";
import { rejectionOf } from "../src/rejection-of";
import { runOnClock } from "../src/run-on-clock";
import { serverFaultUnderLoadControls } from "./server-fault-under-load-controls";

type Fault = FaultUnderLoadControls["fault"];

export class FaultUnderLoadDrill {
	readonly controls: FaultUnderLoadControls;
	faults = 0;
	faulting = false;

	constructor(
		server: FakeServer,
		private readonly clock: FakeClock,
	) {
		this.controls = serverFaultUnderLoadControls(server, clock);
	}

	get faulted(): boolean {
		return this.faults > 0;
	}

	run({
		fault = async () => {},
		...changes
	}: Partial<FaultUnderLoadControls> = {}): Promise<FaultUnderLoadEvidence> {
		return runOnClock(
			this.clock,
			faultUnderLoadScenario({
				...this.controls,
				...changes,
				fault: this.tracked(fault),
			}),
		);
	}

	failureOf(changes: Partial<FaultUnderLoadControls> = {}): Promise<unknown> {
		return rejectionOf(this.run(changes));
	}

	private tracked(fault: Fault): Fault {
		return async (requests) => {
			this.faults += 1;
			this.faulting = true;
			try {
				await fault(requests);
			} finally {
				this.faulting = false;
			}
		};
	}
}
