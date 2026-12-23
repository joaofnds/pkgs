import { stopCases } from "../../src/cases/stop-cases";
import { Mutant } from "../mutant";
import { countsEveryDeliveryAsFirst } from "../mutants/counts-every-delivery-as-first";
import { DropsAcksOnceStopping } from "../mutants/drops-acks-once-stopping";
import { nackAcknowledges } from "../mutants/nack-acknowledges";
import { RefusesAcksOnceStopping } from "../mutants/refuses-acks-once-stopping";

export const stopMutants: Record<keyof typeof stopCases, Mutant> = {
	"acknowledges a handler that finishes while its instance stops, so no instance runs its event again":
		{
			decorator: () => (healthy) => new DropsAcksOnceStopping(healthy),
			failsOn: "the broker holds no delivery of charge pending",
		},
	"hands a competing delivery whose handler still runs at the stop cutoff to a surviving instance as its next attempt":
		{
			decorator: () => nackAcknowledges,
			failsOn: "the survivor receives the event",
		},
	"settles nothing for a handler that finishes after its instance stopped, reports it, and delivers its event again":
		{
			decorator: () => countsEveryDeliveryAsFirst,
			failsOn:
				"the stopped instance reports the late end as an unconfirmed acknowledgement and handles nothing, and the survivor runs the event again",
		},
	"drops a broadcast delivery whose handler still runs at the stop cutoff, and reports it dropped as stopped":
		{
			decorator: () => (healthy) => new RefusesAcksOnceStopping(healthy),
			failsOn: "the stop drops the running broadcast delivery as stopped",
		},
};
