import { broadcastRecreationCases } from "../../src/cases/broadcast-recreation-cases";
import { Mutant } from "../mutant";
import { CountsSlotsPerPosition } from "../mutants/counts-slots-per-position";
import { IgnoresLostPositions } from "../mutants/ignores-lost-positions";
import { ReportsLossAsFailure } from "../mutants/reports-loss-as-failure";

export const broadcastRecreationMutants: Record<
	keyof typeof broadcastRecreationCases,
	Mutant
> = {
	"creates a broadcast position deleted while its instance runs again at new messages, and reports a gap of unknown size":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn: "the instance reports a gap for its deleted position",
		},
	"runs beside a handler of a deleted broadcast position only as many events of the new one as that handler leaves slots free":
		{
			decorator: () => (healthy) => new CountsSlotsPerPosition(healthy),
			failsOn:
				"the new position runs one message in the free slot and leaves the next one waiting",
		},
	"ends a broadcast subscription retired while its instance runs as retired once its position is deleted, with no gap":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"the subscription ends as retired, and reports no gap for its deleted position",
		},
	"creates again at new messages the broadcast position another instance removed while its instance was paused past the threshold, and reports a gap of unknown size":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn: "the resumed instance reports a gap for its removed position",
		},
	"ends a broadcast subscription retired while its instance was paused as retired once it resumes, with no gap":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"the subscription ends as retired, and reports no gap for its removed position",
		},
};
