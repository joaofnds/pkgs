import { lifecycleCases } from "../../src/cases/lifecycle-cases";
import { Mutant } from "../mutant";
import { ackSettlesNothing } from "../mutants/ack-settles-nothing";
import { ConnectsOnce } from "../mutants/connects-once";
import { StoresWhileDisconnected } from "../mutants/stores-while-disconnected";

export const lifecycleMutants: Record<keyof typeof lifecycleCases, Mutant> = {
	"refuses an emit before start as disconnected": {
		decorator: () => (healthy) => new StoresWhileDisconnected(healthy),
		failsOn: "an emit before start is refused as disconnected",
	},
	"refuses an emit after stop as disconnected": {
		decorator: () => (healthy) => new StoresWhileDisconnected(healthy),
		failsOn: "an emit after stop is refused as disconnected",
	},
	"settles each delivery across successive consumer lifetimes on one broker": {
		decorator: () => ackSettlesNothing,
		failsOn: "the last consumer receives nothing an earlier one settled",
	},
	"runs a deploy step's declare and retire and then starts on one instance": {
		decorator: () => (healthy) => new ConnectsOnce(healthy),
		failsOn:
			"the declare, the retire and the start each resolve on one instance",
	},
};
