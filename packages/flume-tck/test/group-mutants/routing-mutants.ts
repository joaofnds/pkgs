import { Deliver } from "@joaofnds/flume-test-support";

import { routingCases } from "../../src/cases/routing-cases";
import { Mutant } from "../mutant";
import { AllToFirstConsumer } from "../mutants/all-to-first-consumer";
import { FirstSubscriptionOnly } from "../mutants/first-subscription-only";

export const routingMutants: Record<keyof typeof routingCases, Mutant> = {
	"splits the work of one subscription across its competing consumers": {
		decorator: () => {
			const first = new Map<string, Deliver>();
			return (healthy) => new AllToFirstConsumer(healthy, first);
		},
		failsOn: "each consumer holds one event",
	},
	"delivers every event to each independent subscription": {
		decorator: () => (healthy) => new FirstSubscriptionOnly(healthy),
		failsOn: "each subscription handles both events",
	},
};
