import { declarationCases } from "../../src/cases/declaration-cases";
import { Mutant } from "../mutant";
import { CreatesPositionsAtNew } from "../mutants/creates-positions-at-new";
import { CreatesTopicsItReads } from "../mutants/creates-topics-it-reads";
import { OwnsSubscriptionEntriesAsTopic } from "../mutants/owns-subscription-entries-as-topic";
import { ReadsEveryEntryAsAbsent } from "../mutants/reads-every-entry-as-absent";
import { ReconcilesNoTopics } from "../mutants/reconciles-no-topics";
import { ReconcilesTopicsByRecreating } from "../mutants/reconciles-topics-by-recreating";
import { RecreatesExistingTopics } from "../mutants/recreates-existing-topics";
import { RefusesExistingPositions } from "../mutants/refuses-existing-positions";
import { ReportsCreatedPositionsAsDeclared } from "../mutants/reports-created-positions-as-declared";
import { ReportsCreatedTopicsAsDeclared } from "../mutants/reports-created-topics-as-declared";
import { ReportsNoSettings } from "../mutants/reports-no-settings";
import { SeesOnlyItsOwnEntries } from "../mutants/sees-only-its-own-entries";
import { StoresAnotherLease } from "../mutants/stores-another-lease";
import { WritesEntriesOnlyForCreatedResources } from "../mutants/writes-entries-only-for-created-resources";
import { WritesNoEntries } from "../mutants/writes-no-entries";
import { topologyMutant } from "../topology-mutant";

export const declarationMutants: Record<keyof typeof declarationCases, Mutant> =
	{
		"writes each entry of a first declaration with its owner and the server time":
			{
				decorator: () => topologyMutant((store) => new WritesNoEntries(store)),
				failsOn:
					"each entry names its owner and a first-declared time read during the start",
			},
		"writes the entries of a topic and position that have none": {
			decorator: () =>
				topologyMutant(
					(store) => new WritesEntriesOnlyForCreatedResources(store),
				),
			failsOn: "the start writes an entry for each resource it adopts",
		},
		"creates a topic another writer created first as the broker holds it": {
			decorator: () =>
				topologyMutant((store) => new ReportsCreatedTopicsAsDeclared(store)),
			failsOn:
				"the create resolves with each setting the other writer's topic holds differently",
		},
		"creates a position another writer created first as the broker holds it": {
			decorator: () =>
				topologyMutant((store) => new ReportsCreatedPositionsAsDeclared(store)),
			failsOn: "the create resolves with the position the broker holds",
		},
		"gives a topic found with no entry the settings its owner declares": {
			decorator: () =>
				topologyMutant((store) => new ReconcilesNoTopics(store)),
			failsOn:
				"a start after the first declaration finds no broker setting that differs from it",
		},
		"reports each broker setting a declared topic holds differently as drift": {
			decorator: () => topologyMutant((store) => new ReportsNoSettings(store)),
			failsOn: "the start reports each differing broker setting as drift",
		},
		"reports what the record holds differently from a later declaration as drift without overwriting it":
			{
				decorator: () =>
					topologyMutant((store) => new SeesOnlyItsOwnEntries(store)),
				failsOn:
					"the later start reports each setting the record holds differently, and the earlier instance, which matches the record, reports none",
			},
		"holds a subscription on an undeclared topic in starting until the owner declares it":
			{
				decorator: () =>
					topologyMutant((store) => new CreatesTopicsItReads(store)),
				failsOn:
					"the start resolves with the subscription waiting in starting, and once admitted it handles the owner's event",
			},
		"keeps every event sent before a waiting subscription notices its topic's owner":
			{
				decorator: () =>
					topologyMutant((store) => new ReconcilesTopicsByRecreating(store)),
				failsOn: "the subscription handles both events",
			},
		"keeps the events of a subscription whose service restarts before noticing its topic's owner":
			{
				decorator: () =>
					topologyMutant((store) => new ReconcilesTopicsByRecreating(store)),
				failsOn: "the restarted subscription handles both events",
			},
		"gives a topic a waiting subscription created the strategy its owner declares":
			{
				decorator: () =>
					topologyMutant((store) => new ReconcilesNoTopics(store)),
				failsOn: "archive handles what the window kept",
			},
		"rejects an emit to an undeclared topic as not declared until the owner declares it":
			{
				decorator: () =>
					topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
				failsOn:
					"an emit is rejected as not declared before the owner declares the topic and stored after",
			},
		"starts a retained subscription on a window topic at the oldest message the topic holds":
			{
				decorator: () =>
					topologyMutant((store) => new CreatesPositionsAtNew(store)),
				failsOn:
					"the retained subscription handles what the topic held before its first declaration",
			},
		"refuses a retained start on an untilAcknowledged topic without creating its position":
			{
				decorator: () =>
					topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
				failsOn:
					"the start is refused naming from, and the subscription has no position",
			},
		"starts a verifying instance over what a deploy step declared, leaving the entries as written":
			{
				decorator: () =>
					topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
				failsOn:
					"the verifying start runs the subscription and leaves both entries as the deploy step wrote them",
			},
		"ends the subscriptions of a missing topic as not declared when verifying, creating nothing for them, and starts the rest":
			{
				decorator: () =>
					topologyMutant((store) => new CreatesTopicsItReads(store)),
				failsOn:
					"the missing topic's subscription ends as not declared with no topic, position or entry created, and the declared topic's subscription runs",
			},
		"declares a topic and subscription two instances first declare at once as one entry and one set of resources":
			{
				decorator: () => {
					const created = new Set<string>();
					return topologyMutant(
						(store) => new RefusesExistingPositions(store, created),
					);
				},
				failsOn:
					"both starts resolve, the topic and subscription each have an entry, and the instances handle each event once between them",
			},
		"loses no pending or unread event when a racing first declaration creates the topic and its positions again":
			{
				decorator: () =>
					topologyMutant((store) => new RecreatesExistingTopics(store)),
				failsOn: "both subscriptions handle both events",
			},
		"records a declaration stating the defaults and one omitting them as the same entries":
			{
				decorator: () =>
					topologyMutant((store) => new StoresAnotherLease(store)),
				failsOn:
					"the declaration omitting the defaults reports no drift and leaves the entries as the stated one wrote them",
			},
		"records each subscription as owned by the namespace that declares it": {
			decorator: () =>
				topologyMutant((store) => new OwnsSubscriptionEntriesAsTopic(store)),
			failsOn:
				"the topic stays owned by the namespace that declared it, and the billing subscription is owned by billing",
		},
	};
