import { lifecycleCases } from "../../src/cases/lifecycle-cases";
import { Mutant } from "../mutant";
import { ackSettlesNothing } from "../mutants/ack-settles-nothing";
import { ConnectsOnce } from "../mutants/connects-once";
import { ListsNothingWhileDisconnected } from "../mutants/lists-nothing-while-disconnected";
import { StoresWhileDisconnected } from "../mutants/stores-while-disconnected";

export const lifecycleMutants: Record<keyof typeof lifecycleCases, Mutant> = {
	"refuses a publish before it connects as disconnected": {
		decorator: () => (healthy) => new StoresWhileDisconnected(healthy),
		failsOn: "a publish before the broker connects is refused as disconnected",
	},
	"refuses to list parked events before it connects as disconnected": {
		decorator: () => (healthy) => new ListsNothingWhileDisconnected(healthy),
		failsOn:
			"a listing of parked events before the broker connects is refused as disconnected",
	},
	"refuses a publish after it closes as disconnected": {
		decorator: () => (healthy) => new StoresWhileDisconnected(healthy),
		failsOn: "a publish after the broker closes is refused as disconnected",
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
