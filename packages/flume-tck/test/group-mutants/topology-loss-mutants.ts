import { topologyLossCases } from "../../src/cases/topology-loss-cases";
import { Mutant } from "../mutant";
import { CreatesPositionsOnDeletedTopics } from "../mutants/creates-positions-on-deleted-topics";
import { CreatesPositionsOnce } from "../mutants/creates-positions-once";
import { CreatesTopicsOnce } from "../mutants/creates-topics-once";
import { KeepsLengthsOfDeletedTopics } from "../mutants/keeps-lengths-of-deleted-topics";
import { PublishesToDeletedTopics } from "../mutants/publishes-to-deleted-topics";
import { ReadsEveryEntryAsAbsent } from "../mutants/reads-every-entry-as-absent";
import { RecordsNoLosses } from "../mutants/records-no-losses";
import { ReportsLossAsFailure } from "../mutants/reports-loss-as-failure";
import { retentionMutant } from "../retention-mutant";
import { topologyMutant } from "../topology-mutant";

export const topologyLossMutants: Record<
	keyof typeof topologyLossCases,
	Mutant
> = {
	"shows a subscription that ends on its own as terminal with its cause in status(), reports it as subscriptionEnded, and keeps its sibling handling events":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"status() shows the ended subscription terminal with its cause and its sibling running, the probe reports the end once, and the sibling handles the next event",
		},
	"ends every running subscription of a topic as lost when its stream is deleted":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"each subscription of the deleted topic ends as lost with a TopologyLostError",
		},
	"reports a gap of unknown size for a running subscription whose position is deleted, and none for its sibling":
		{
			decorator: () => retentionMutant((sweep) => new RecordsNoLosses(sweep)),
			failsOn: "the subscription whose position was deleted reports its gap",
		},
	"reports a gap of unknown size for every running subscription of a topic whose stream is deleted":
		{
			decorator: () => retentionMutant((sweep) => new RecordsNoLosses(sweep)),
			failsOn: "both subscriptions of the deleted topic report their gaps",
		},
	"rejects an emit to a topic whose stream was deleted as lost": {
		decorator: () => (healthy) => new PublishesToDeletedTopics(healthy),
		failsOn: "the emit is rejected with reason lost",
	},
	"reads the length of a topic whose stream was deleted as zero": {
		decorator: () =>
			topologyMutant(
				(store, healthy) => new KeepsLengthsOfDeletedTopics(store, healthy),
			),
		failsOn:
			"the topic holds one message before its stream is deleted and none after",
	},
	"ends a subscription new to a topic whose stream was deleted as lost": {
		decorator: () =>
			topologyMutant(
				(store, healthy) =>
					new CreatesPositionsOnDeletedTopics(store, healthy.server),
			),
		failsOn:
			"the start ends the new subscription as lost with a TopologyLostError",
	},
	"ends a subscription whose position was deleted as lost on the next start": {
		decorator: () =>
			topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
		failsOn:
			"the next start ends the subscription as lost with a TopologyLostError",
	},
	"rejects a declare naming a subscription whose position was deleted as lost, and leaves it deleted":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the declare rejects naming the subscription as lost and creates no part of its position again",
		},
	"recreates a topic whose stream was deleted and a subscription beside it": {
		decorator: () => {
			const created = new Set<string>();
			return topologyMutant((store) => new CreatesTopicsOnce(store, created));
		},
		failsOn: "the recreate resolves, and the topic and the position exist",
	},
	"runs a subscription recreated beside its deleted topic on the events emitted after":
		{
			decorator: () => {
				const created = new Set<string>();
				return topologyMutant(
					(store) => new CreatesPositionsOnce(store, created),
				);
			},
			failsOn:
				"the recreated subscription handles the event emitted after the recreate",
		},
};
