import { recordEntryCases } from "../../src/cases/record-entry-cases";
import { Mutant } from "../mutant";
import { AdmitsEveryRedrive } from "../mutants/admits-every-redrive";
import { KeepsFirstEntryReads } from "../mutants/keeps-first-entry-reads";
import { ReplacesUnreadableEntries } from "../mutants/replaces-unreadable-entries";
import { SizesEntriesAtFirstWrite } from "../mutants/sizes-entries-at-first-write";
import { topologyMutant } from "../topology-mutant";

export const recordEntryMutants: Record<keyof typeof recordEntryCases, Mutant> =
	{
		"ends only the subscription whose stored entry lacks a field as an invalid record":
			{
				decorator: () =>
					topologyMutant((store) => new ReplacesUnreadableEntries(store)),
				failsOn:
					"the subscription whose entry was written by another writer ends, and its sibling runs",
			},
		"ends only the subscription whose stored entry holds a field of the wrong type as an invalid record":
			{
				decorator: () =>
					topologyMutant((store) => new ReplacesUnreadableEntries(store)),
				failsOn:
					"the subscription whose entry was written by another writer ends, and its sibling runs",
			},
		"ends only the subscription whose stored entry holds a setting outside its bound as an invalid record":
			{
				decorator: () =>
					topologyMutant((store) => new ReplacesUnreadableEntries(store)),
				failsOn:
					"the subscription whose entry was written by another writer ends, and its sibling runs",
			},
		"ends only the subscription whose stored entry is of a version it does not support as unsupported":
			{
				decorator: () =>
					topologyMutant((store) => new ReplacesUnreadableEntries(store)),
				failsOn:
					"the subscription whose entry was written by another writer ends, and its sibling runs",
			},
		"ends the subscriptions of a topic whose stored entry is invalid and starts those of another topic":
			{
				decorator: () =>
					topologyMutant((store) => new ReplacesUnreadableEntries(store)),
				failsOn:
					"the subscription on the topic with the invalid entry ends as an invalid record, and the other topic's runs",
			},
		"sweeps nothing of a topic whose stored entry turns invalid while it runs, and sweeps every other topic":
			{
				decorator: () =>
					topologyMutant((store) => new KeepsFirstEntryReads(store)),
				failsOn:
					"the topic whose entry turned invalid keeps every message past its age, while the other topic is swept",
			},
		"rejects an emit to a topic whose stored entry holds a setting outside its bound as an invalid record":
			{
				decorator: () =>
					topologyMutant((store) => new ReplacesUnreadableEntries(store)),
				failsOn: "the emit is rejected with the cause the topic's entry gives",
			},
		"rejects an emit to a topic whose stored entry is of a version it does not support as unsupported":
			{
				decorator: () =>
					topologyMutant((store) => new ReplacesUnreadableEntries(store)),
				failsOn: "the emit is rejected with the cause the topic's entry gives",
			},
		"refuses to list or redrive the parked messages of a subscription whose stored entry holds a setting outside its bound as an invalid record":
			{
				decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
				failsOn:
					"listing and redriving each refuse with the cause the subscription's entry gives, and its parked message stays parked",
			},
		"refuses to list or redrive the parked messages of a subscription whose stored entry is of a version it does not support as unsupported":
			{
				decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
				failsOn:
					"listing and redriving each refuse with the cause the subscription's entry gives, and its parked message stays parked",
			},
		"leaves each stored entry it cannot act on as it was stored": {
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn: "the start leaves both entries as the other writer stored them",
		},
		"reads a stored entry holding fields it does not know as the entry it extends":
			{
				decorator: () => {
					const slots = new Map<string, number>();
					return topologyMutant(
						(store) => new SizesEntriesAtFirstWrite(store, slots),
					);
				},
				failsOn: "the subscription runs and the start reports no drift",
			},
	};
