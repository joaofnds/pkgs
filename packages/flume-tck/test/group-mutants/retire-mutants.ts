import { retireCases } from "../../src/cases/retire-cases";
import { claimsDeletedPositions } from "../claims-deleted-positions";
import { claimsDeletedTopics } from "../claims-deleted-topics";
import { Mutant } from "../mutant";
import { AdmitsEveryRedrive } from "../mutants/admits-every-redrive";
import { IgnoresLostPositions } from "../mutants/ignores-lost-positions";
import { ListsNoSubscriptions } from "../mutants/lists-no-subscriptions";
import { ReadsEveryEntryAsAbsent } from "../mutants/reads-every-entry-as-absent";
import { ReportsReplacementsWithoutWriting } from "../mutants/reports-replacements-without-writing";
import { StarvesRestoredPositions } from "../mutants/starves-restored-positions";
import { topologyMutant } from "../topology-mutant";

export const retireMutants: Record<keyof typeof retireCases, Mutant> = {
	"retires a subscription by writing its entry as a tombstone and deleting its position":
		{
			decorator: claimsDeletedPositions,
			failsOn:
				"the entry keeps its settings, owner and first-declared time as a tombstone, and the position is gone",
		},
	"deletes the position of a subscription a crashed retire left tombstoned on a rerun":
		{
			decorator: claimsDeletedPositions,
			failsOn:
				"the rerun deletes the position the crashed retire left, and the entry stays a tombstone",
		},
	"ends a retired subscription as retired on an instance that starts after the retire":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the instance that still registers the subscription ends it as retired at start",
		},
	"ends a subscription running on another instance as retired when it is retired":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn: "the running subscription ends as retired",
		},
	"reports no gap for a subscription retired while it runs, as it does for a sibling whose position is then deleted":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the retired subscription ends as retired with no gap, and only the lost sibling reports one",
		},
	"ends a subscription retired while its only slot is busy, between its reads, as retired":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn: "the retired subscription ends",
		},
	"retires a topic whose subscriptions are all retired by writing its entry as a tombstone and deleting its stream":
		{
			decorator: claimsDeletedTopics,
			failsOn: "the topic entry is a tombstone and its stream is gone",
		},
	"deletes the stream of a topic a crashed retire left tombstoned on a rerun": {
		decorator: claimsDeletedTopics,
		failsOn:
			"the rerun deletes the stream the crashed retire left, and the entry stays a tombstone",
	},
	"deletes the stream a subscription created ahead of its topic's owner once the subscription is retired":
		{
			decorator: () =>
				topologyMutant((store) => new ListsNoSubscriptions(store)),
			failsOn: "the retire is accepted and the stream is gone",
		},
	"refuses to retire a topic with an active subscription, leaving the topic as it was":
		{
			decorator: () =>
				topologyMutant((store) => new ListsNoSubscriptions(store)),
			failsOn:
				"the retire is refused naming active subscriptions, and the topic keeps its entry and stream",
		},
	"refuses a topic retire from a namespace that does not own the topic": {
		decorator: () =>
			topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
		failsOn: "the retire is refused naming the owner",
	},
	"rejects an emit to a retired topic as retired and stores nothing": {
		decorator: () =>
			topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
		failsOn:
			"the emit is rejected with reason retired and the topic has no stream",
	},
	"deletes within two sweeps a position a start created after the retire deleted it":
		{
			decorator: claimsDeletedPositions,
			failsOn:
				"the start creates the position again after the retire, and two sweeps later no part of it is left",
		},
	"ends a subscription recreated between a sweep's read of its retired entry and its delete as lost":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn:
				"the recreated subscription ends once the sweep deletes its position",
		},
	"restores with another recreate a subscription a racing sweep deleted": {
		decorator: () => {
			const lost = new Set<string>();
			return (healthy) => new StarvesRestoredPositions(healthy, lost);
		},
		failsOn: "the subscription recreated a second time handles a new event",
	},
	"refuses to list or redrive the parked messages of a retired subscription": {
		decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
		failsOn: "listing and redriving are each refused as retired",
	},
	"deletes within two sweeps the stream and position of a retired topic a racing declaration created again":
		{
			decorator: claimsDeletedTopics,
			failsOn:
				"the racing declaration creates the stream and position again after the retire, and two sweeps later nothing of either is left",
		},
};
