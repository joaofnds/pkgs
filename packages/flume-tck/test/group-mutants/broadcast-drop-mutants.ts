import { broadcastDropCases } from "../../src/cases/broadcast-drop-cases";
import { Mutant } from "../mutant";
import { dropsAcksOfRedeliveries } from "../mutants/drops-acks-of-redeliveries";
import { refusesEveryAck } from "../mutants/refuses-every-ack";

export const broadcastDropMutants: Record<
	keyof typeof broadcastDropCases,
	Mutant
> = {
	"runs a failing broadcast delivery again in place on each of its attempts, then drops it as exhausted and counts it":
		{
			decorator: () => refusesEveryAck,
			failsOn: "the delivery is dropped",
		},
	"drops a broadcast delivery whose handler throws PermanentFailure, without running it again, and counts it":
		{
			decorator: () => refusesEveryAck,
			failsOn: "the delivery is dropped",
		},
	"drops a failing broadcast delivery as retention-deadline when its message is too close to its topic's age for a retry, and counts it":
		{
			decorator: () => refusesEveryAck,
			failsOn: "the delivery is dropped",
		},
	"sets aside a broadcast message its instance receives again while its handler still runs after a pause past the lease, and the running handler's acknowledgement settles it":
		{
			decorator: () => dropsAcksOfRedeliveries,
			failsOn: "the topic holds 0 messages",
		},
};
