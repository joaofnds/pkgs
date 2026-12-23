import { broadcastDropCases } from "../../src/cases/broadcast-drop-cases";
import { Mutant } from "../mutant";
import { countsFreshAsRedelivery } from "../mutants/counts-fresh-as-redelivery";
import { dropsAcksOfRedeliveries } from "../mutants/drops-acks-of-redeliveries";

export const broadcastDropMutants: Record<
	keyof typeof broadcastDropCases,
	Mutant
> = {
	"runs a failing broadcast delivery again in place on each of its attempts, then drops it as exhausted and counts it":
		{
			decorator: () => countsFreshAsRedelivery,
			failsOn:
				"the handler runs once per attempt on the instance, then the delivery drops as exhausted and counts in the subscription's status",
		},
	"drops a broadcast delivery whose handler throws PermanentFailure, without running it again, and counts it":
		{
			decorator: () => countsFreshAsRedelivery,
			failsOn:
				"the handler runs once, then the delivery drops as permanent-failure and counts in the subscription's status",
		},
	"drops a failing broadcast delivery as retention-deadline when its message is too close to its topic's age for a retry, and counts it":
		{
			decorator: () => countsFreshAsRedelivery,
			failsOn:
				"the handler runs once, then the delivery drops as retention-deadline and counts in the subscription's status",
		},
	"sets aside a broadcast message its instance receives again while its handler still runs after a pause past the lease, and the running handler's acknowledgement settles it":
		{
			decorator: () => dropsAcksOfRedeliveries,
			failsOn: "the topic holds 0 messages",
		},
};
