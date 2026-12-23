import { redeliveryCases } from "../../src/cases/redelivery-cases";
import { Mutant } from "../mutant";
import { nackAcknowledges } from "../mutants/nack-acknowledges";
import { NackReachesSibling } from "../mutants/nack-reaches-sibling";
import { rejectionAcknowledges } from "../mutants/rejection-acknowledges";

export const redeliveryMutants: Record<keyof typeof redeliveryCases, Mutant> = {
	"redelivers a nacked event with its delivery count raised to 2": {
		decorator: () => nackAcknowledges,
		failsOn: "the event is redelivered",
	},
	"redelivers a message whose delivery callback rejected": {
		decorator: () => rejectionAcknowledges,
		failsOn: "the message is redelivered",
	},
	"keeps a failing handler from affecting an independent subscription": {
		decorator: () => (healthy) => new NackReachesSibling(healthy),
		failsOn: "the independent subscription handles each event once",
	},
};
