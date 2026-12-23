import { byteLimitCases } from "../../src/cases/byte-limit-cases";
import { Mutant } from "../mutant";
import { CreatesTopicsWithoutLimits } from "../mutants/creates-topics-without-limits";
import { ReconcilesNoTopics } from "../mutants/reconciles-no-topics";
import { topologyMutant } from "../topology-mutant";

export const byteLimitMutants: Record<keyof typeof byteLimitCases, Mutant> = {
	"refuses an emit as full when it would take a topic past maxBytes": {
		decorator: () =>
			topologyMutant((store) => new CreatesTopicsWithoutLimits(store)),
		failsOn:
			"an emit that would take the topic past maxBytes is refused as full",
	},
	"admits an emit within the maxBytes a reconcile raised": {
		decorator: () => topologyMutant((store) => new ReconcilesNoTopics(store)),
		failsOn: "an emit within the maxBytes a reconcile raised is stored",
	},
};
