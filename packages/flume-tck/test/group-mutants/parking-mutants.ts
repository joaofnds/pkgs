import { parkingCases } from "../../src/cases/parking-cases";
import { Mutant } from "../mutant";
import { acknowledgesRefusedParks } from "../mutants/acknowledges-refused-parks";
import { AdmitsEveryRedrive } from "../mutants/admits-every-redrive";
import { countsFreshAsRedelivery } from "../mutants/counts-fresh-as-redelivery";
import { IgnoresLostPositions } from "../mutants/ignores-lost-positions";
import { IgnoresRedriveSignal } from "../mutants/ignores-redrive-signal";
import { ListsFromTheStart } from "../mutants/lists-from-the-start";
import { ListsOnlyDeadLetters } from "../mutants/lists-only-dead-letters";
import { ListsUnderTheJoinedName } from "../mutants/lists-under-the-joined-name";
import { ParksWithoutDeduplication } from "../mutants/parks-without-deduplication";
import { RedrivesToTheTopic } from "../mutants/redrives-to-the-topic";
import { ReportsLostParkingAsLostPosition } from "../mutants/reports-lost-parking-as-lost-position";
import { ReportsParkingLossAsTopologyLoss } from "../mutants/reports-parking-loss-as-topology-loss";
import { MutatedServer } from "../mutated-server";
import { topologyMutant } from "../topology-mutant";

export const parkingMutants: Record<keyof typeof parkingCases, Mutant> = {
	"parks a delivery whose handler throws PermanentFailure on its first delivery":
		{
			decorator: () => countsFreshAsRedelivery,
			failsOn:
				"the handler runs once, then the delivery parks as a permanent failure",
		},
	"parks a delivery its codec refuses with PermanentFailure on its first delivery without running its handler":
		{
			decorator: () => countsFreshAsRedelivery,
			failsOn:
				"the delivery parks at once as a codec failure and its handler never runs",
		},
	"lists a subscription's parked messages oldest first, a page at a time, each with its cause and delivery count, and none of a sibling subscription's":
		{
			decorator: () => (healthy) => new ListsFromTheStart(healthy),
			failsOn:
				"each page lists the subscription's own parked messages oldest first, and the next page starts after the last position listed",
		},
	"parks a delivery once when the instance that parked it dies before acknowledging it, and another instance parks it again":
		{
			decorator: () => (healthy) => healthy,
			server: () => new MutatedServer(new ParksWithoutDeduplication()),
			failsOn: "the subscription holds one parked message for the delivery",
		},
	"ends a subscription as lost when its park finds the parking deleted outside flume":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn: "the park fails and the subscription ends",
		},
	"parks the delivery a deleted parking left pending once a recreate makes the parking again":
		{
			decorator: () => acknowledgesRefusedParks,
			failsOn: "the recreated subscription parks the delivery",
		},
	"refuses to list or redrive the parked messages of a subscription never declared":
		{
			decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
			failsOn: "listing and redriving are each refused as not declared",
		},
	"counts an unknown number of expired parked messages for a subscription whose park finds its parking deleted, and no gap":
		{
			decorator: () => (healthy) =>
				new ReportsParkingLossAsTopologyLoss(healthy),
			failsOn: "the park that found the parking deleted is counted",
		},
	"ends as lost and counts an unknown number of expired parked messages, and no gap, for a subscription whose parking was deleted while no instance ran":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsLostParkingAsLostPosition(store)),
			failsOn: "the lost parking is counted",
		},
	"redrives a subscription's parked messages back to it alone as first attempts, each once however many instances redrive at once":
		{
			decorator: () => (healthy) => new RedrivesToTheTopic(healthy),
			failsOn:
				"each parked charge runs once more as its first attempt, no refund runs again, and the parking is left empty",
		},
	"moves nothing when the signal of a redrive has aborted already": {
		decorator: () => (healthy) => new IgnoresRedriveSignal(healthy),
		failsOn: "the message stays parked at its position",
	},
	"keeps the parked messages of two subscriptions apart when one's namespace and name join into the other's":
		{
			decorator: () => (healthy) => new ListsUnderTheJoinedName(healthy),
			failsOn: "each subscription lists only the message it parked itself",
		},
	"lists a parked record whose bytes do not decode, in its place among the subscription's parked messages, with the error that refused them":
		{
			decorator: () => (healthy) => new ListsOnlyDeadLetters(healthy),
			failsOn:
				"the listing holds the undecodable record between the two parked messages, with the error that refused it",
		},
};
