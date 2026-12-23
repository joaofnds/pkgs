import { backlogCases } from "../../src/cases/backlog-cases";
import { Mutant } from "../mutant";
import { SwapsLagAndParked } from "../mutants/swaps-lag-and-parked";
import { retentionMutant } from "../retention-mutant";

export const backlogMutants: Record<keyof typeof backlogCases, Mutant> = {
	"shows in status() what each subscription has yet to receive as its lag and what its parking holds":
		{
			decorator: () => retentionMutant((sweep) => new SwapsLagAndParked(sweep)),
			failsOn:
				"status() shows a subscription that parked every event with no lag and every event parked, and a subscription with no running instance with every event as its lag and none parked",
		},
};
