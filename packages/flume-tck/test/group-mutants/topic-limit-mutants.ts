import { topicLimitCases } from "../../src/cases/topic-limit-cases";
import { Mutant } from "../mutant";
import { CreatesTopicsWithoutLimits } from "../mutants/creates-topics-without-limits";
import { ReconcilesNoTopics } from "../mutants/reconciles-no-topics";
import { topologyMutant } from "../topology-mutant";

export const topicLimitMutants: Record<keyof typeof topicLimitCases, Mutant> = {
	"refuses an emit as full once a topic holds maxEntries messages": {
		decorator: () =>
			topologyMutant((store) => new CreatesTopicsWithoutLimits(store)),
		failsOn:
			"an emit to a topic holding maxEntries messages is refused as full",
	},
	"admits an emit below the maxEntries a reconcile raised": {
		decorator: () => topologyMutant((store) => new ReconcilesNoTopics(store)),
		failsOn:
			"an emit to a topic below the maxEntries a reconcile raised is stored",
	},
};
