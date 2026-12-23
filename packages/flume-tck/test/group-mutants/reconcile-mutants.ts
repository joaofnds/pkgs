import { reconcileCases } from "../../src/cases/reconcile-cases";
import { claimsDeletedTopics } from "../claims-deleted-topics";
import { Mutant } from "../mutant";
import { CreatesPositionsAtRetained } from "../mutants/creates-positions-at-retained";
import { KeepsFirstEntryReads } from "../mutants/keeps-first-entry-reads";
import { ReadsEveryEntryAsAbsent } from "../mutants/reads-every-entry-as-absent";
import { ReplacesEntriesBlindly } from "../mutants/replaces-entries-blindly";
import { ReportsDeletedTopicsAsPresent } from "../mutants/reports-deleted-topics-as-present";
import { ReportsReplacementsWithoutWriting } from "../mutants/reports-replacements-without-writing";
import { topologyMutant } from "../topology-mutant";

export const reconcileMutants: Record<keyof typeof reconcileCases, Mutant> = {
	"writes an owned topic's reconciled settings to its entry, keeping its owner and first declaration time":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the reconciled entry holds the declared settings with the owner, first-declared time and state it had",
		},
	"refuses a reconciled strategy change with a topology mismatch, leaving the entry as it was":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the reconcile is refused naming the strategy, and the entry keeps the strategy it recorded",
		},
	"leaves a topic another namespace owns as it is on reconcile and reports its drift":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the entry keeps its owner's settings, and the reconcile reports each setting it holds differently as drift",
		},
	"writes a subscription's reconciled maximum attempts to its entry, keeping its first declaration time":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the reconciled subscription entry holds the declared maximum attempts with the first-declared time and state it had",
		},
	"brings a running instance's drift in line with a reconcile within one re-read period":
		{
			decorator: () =>
				topologyMutant((store) => new KeepsFirstEntryReads(store)),
			failsOn:
				"the running instance reports no drift once it re-reads the reconciled entry",
		},
	"ends a retired topic and its retired subscription on reconcile, leaving their tombstones and creating no stream":
		{
			decorator: claimsDeletedTopics,
			failsOn:
				"the reconcile names the topic and the subscription retired, leaves both tombstones as they were, and creates no stream",
		},
	"names a topic whose stream was deleted outside flume as lost on reconcile, with its subscription, and reconciles the other topics":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsDeletedTopicsAsPresent(store)),
			failsOn:
				"the reconcile names the topic and the subscription lost, leaves both their entries as they were, and brings the other topic in line",
		},
	"refuses a reconciled delivery change with a topology mismatch, leaving the entry as it was":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the reconcile is refused naming the delivery, and the subscription entry keeps the delivery it recorded",
		},
	"recreates a lost position empty and keeps a present one with what it holds":
		{
			decorator: () =>
				topologyMutant((store) => new CreatesPositionsAtRetained(store)),
			failsOn:
				"the recreated subscription handles only the event emitted after it, and the kept one also handles the event it held",
		},
	"lets one of several writers holding the same read replace an entry": {
		decorator: () =>
			topologyMutant((store) => new ReplacesEntriesBlindly(store)),
		failsOn: "exactly one of the writers that read the same entry replaces it",
	},
};
