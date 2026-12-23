import { parkRefusalCases } from "../../src/cases/park-refusal-cases";
import { Mutant } from "../mutant";
import { acknowledgesRefusedParks } from "../mutants/acknowledges-refused-parks";

export const parkRefusalMutants: Record<keyof typeof parkRefusalCases, Mutant> =
	{
		"reports a refused park and leaves its delivery pending, then parks it on a later delivery once parking writes succeed":
			{
				decorator: () => acknowledgesRefusedParks,
				failsOn: "the delivery is parked",
			},
		"keeps a delivery past its attempts pending while its parks are refused, refusing its park on every delivery, and parks it as delivery-limit once parking writes succeed":
			{
				decorator: () => acknowledgesRefusedParks,
				failsOn: "the park is refused on three deliveries",
			},
	};
