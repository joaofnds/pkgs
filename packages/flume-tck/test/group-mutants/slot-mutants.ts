import { slotCases } from "../../src/cases/slot-cases";
import { Mutant } from "../mutant";
import { CapsTheFleet } from "../mutants/caps-the-fleet";
import { FleetSeats } from "../mutants/fleet-seats";
import { RunsPastItsSlots } from "../mutants/runs-past-its-slots";

export const slotMutants: Record<keyof typeof slotCases, Mutant> = {
	"runs no more handlers at once on an instance than its slots, four by default":
		{
			decorator: () => (healthy) => new RunsPastItsSlots(healthy),
			failsOn:
				"each instance runs as many events as its slots, and reads none it cannot run",
		},
	"runs the slots of every instance at once, with no ceiling across the fleet":
		{
			decorator: () => {
				const seats = new FleetSeats(64);
				return (healthy) => new CapsTheFleet(healthy, seats);
			},
			failsOn: "every instance runs as many events as its slots",
		},
};
