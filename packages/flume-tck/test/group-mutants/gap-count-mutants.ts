import { gapCountCases } from "../../src/cases/gap-count-cases";
import { Mutant } from "../mutant";
import {
	CountsAnotherSweepsRemovals,
	LastCount,
} from "../mutants/counts-another-sweeps-removals";
import { CountsEveryRemovalAsNeverDelivered } from "../mutants/counts-every-removal-as-never-delivered";
import { RefusesEveryAck } from "../mutants/refuses-every-ack";
import { retentionMutant } from "../retention-mutant";

export const gapCountMutants: Record<keyof typeof gapCountCases, Mutant> = {
	"counts each message the sweep removed before a subscription confirmed it, by whether the subscription had received it":
		{
			decorator: () =>
				retentionMutant(
					(sweep) => new CountsEveryRemovalAsNeverDelivered(sweep),
				),
			failsOn:
				"a subscription's gaps count each removed message it had yet to receive as never delivered and each it held as removed while pending, each count under the broker's bound, and the probes' gap events add up to the same counts",
		},
	"counts what the sweep removed before each broadcast instance confirmed it into the subscription's totals":
		{
			decorator: () =>
				retentionMutant(
					(sweep) => new CountsEveryRemovalAsNeverDelivered(sweep),
				),
			failsOn:
				"the subscription's one set of totals counts what each broadcast instance had yet to receive and what each held, and the probes' gap events add up to the same counts",
		},
	"leaves the gap totals of a topic two instances sweep at once equal to what the sweeps removed":
		{
			decorator: () => {
				const last = new Map<string, LastCount>();
				const recounted = new Map<string, number>();

				return retentionMutant(
					(sweep, healthy) =>
						new CountsAnotherSweepsRemovals(sweep, healthy, last, recounted),
				);
			},
			failsOn:
				"two instances sweeping a topic at once leave each instance's totals and the gap events of both probes counting each removed message once",
		},
	"acknowledges a delivery whose message the sweep removed while its handler ran":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the held subscription settles its delivery",
		},
};
