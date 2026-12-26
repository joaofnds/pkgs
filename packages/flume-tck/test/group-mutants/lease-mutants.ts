import { MIN_LEASE_MS } from "@joaofnds/flume/adapter/testing";

import { leaseCases } from "../../src/cases/lease-cases";
import { Mutant } from "../mutant";
import { EnforcesItsOwnLease } from "../mutants/enforces-its-own-lease";
import { extendsNothing } from "../mutants/extends-nothing";
import { handsNothingBack } from "../mutants/hands-nothing-back";
import { ReportsTheDeclaredLease } from "../mutants/reports-the-declared-lease";
import { StoresAnotherLease } from "../mutants/stores-another-lease";
import { topologyMutant } from "../topology-mutant";

export const leaseMutants: Record<keyof typeof leaseCases, Mutant> = {
	"keeps a delivery from redelivery while its handler runs past the lease": {
		decorator: () => extendsNothing,
		failsOn: "the event runs once, as attempt 1, through four leases",
	},
	"holds a delivery for the lease its record holds, whatever lease the holder declares":
		{
			decorator: () => (healthy) =>
				new EnforcesItsOwnLease(
					topologyMutant((store) => new ReportsTheDeclaredLease(store))(
						healthy,
					),
					MIN_LEASE_MS,
				),
			failsOn:
				"the event runs once, as attempt 1, through four of the recorded leases",
		},
	"aborts a handler at its deadline and hands its delivery back": {
		decorator: () => handsNothingBack,
		failsOn: "the handed-back delivery runs again",
	},
	"stores a 30 s lease in the entry of a subscription declared with none": {
		decorator: () => topologyMutant((store) => new StoresAnotherLease(store)),
		failsOn:
			"the subscription's entry holds the default settings, a lease of 30 s among them",
	},
};
