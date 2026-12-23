import { retryCases } from "../../src/cases/retry-cases";
import { Mutant } from "../mutant";
import { countsEveryDeliveryAsFirst } from "../mutants/counts-every-delivery-as-first";
import { countsFreshAsRedelivery } from "../mutants/counts-fresh-as-redelivery";
import { countsOnlyDeliveriesItReceives } from "../mutants/counts-only-deliveries-it-receives";
import { retriesAtOnce } from "../mutants/retries-at-once";
import { SeesOnlyItsOwnEntries } from "../mutants/sees-only-its-own-entries";
import { spendsAttemptsBehindParks } from "../mutants/spends-attempts-behind-parks";
import { topologyMutant } from "../topology-mutant";

export const retryMutants: Record<keyof typeof retryCases, Mutant> = {
	"runs a delivery whose handler always fails on each of its attempts, then parks it as exhausted":
		{
			decorator: () => countsFreshAsRedelivery,
			failsOn:
				"the handler runs once per attempt, then the delivery parks as exhausted",
		},
	"runs a failing delivery for the maximum attempts its record holds rather than the ones its instance declares, and reports the difference as drift":
		{
			decorator: () =>
				topologyMutant((store) => new SeesOnlyItsOwnEntries(store)),
			failsOn:
				"the handler runs once per attempt the record allows, the delivery parks as exhausted on the last, and the instance reports the maximum attempts it declares differently",
		},
	"runs each delivery within its maximum attempts while a park holds the subscription's only slot, and parks none it did not run":
		{
			decorator: () => spendsAttemptsBehindParks,
			failsOn:
				"the retry that fell due behind the held park runs at its next attempt once the slot frees, and each event parks only after its handler ran",
		},
	"parks a delivery whose handler crashes its instance on every run as delivery-limit once its count passes the maximum attempts, without running it again":
		{
			decorator: () => countsEveryDeliveryAsFirst,
			failsOn: "the delivery is parked",
		},
	"parks a delivery lost in transit on its last attempt as delivery-limit, without running it":
		{
			decorator: () => countsOnlyDeliveriesItReceives,
			failsOn:
				"the lost attempt counts, so the delivery read again past its only attempt parks as delivery-limit with its count and never runs",
		},
	"parks a delivery lost in transit as exhausted when its handler fails at its last count, after fewer runs than its maximum attempts":
		{
			decorator: () => countsOnlyDeliveriesItReceives,
			failsOn: "the delivery is parked",
		},
	"starts each retry of a failing delivery inside the retry curve's bound": {
		decorator: () => retriesAtOnce,
		failsOn:
			"each retry starts no earlier than its jittered delay allows and no later than its delay plus the adapter's lateness",
	},
};
