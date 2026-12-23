import { backlogCases } from "../src/cases/backlog-cases";
import { broadcastCases } from "../src/cases/broadcast-cases";
import { broadcastDropCases } from "../src/cases/broadcast-drop-cases";
import { broadcastRecreationCases } from "../src/cases/broadcast-recreation-cases";
import { byteLimitCases } from "../src/cases/byte-limit-cases";
import { byteLimitRefusalCases } from "../src/cases/byte-limit-refusal-cases";
import { declarationCases } from "../src/cases/declaration-cases";
import { deliveryCases } from "../src/cases/delivery-cases";
import { envelopeCases } from "../src/cases/envelope-cases";
import { fenceCases } from "../src/cases/fence-cases";
import { gapCountCases } from "../src/cases/gap-count-cases";
import { leaseCases } from "../src/cases/lease-cases";
import { lifecycleCases } from "../src/cases/lifecycle-cases";
import { parkRefusalCases } from "../src/cases/park-refusal-cases";
import { parkingCases } from "../src/cases/parking-cases";
import { publishDeduplicationCases } from "../src/cases/publish-deduplication-cases";
import { reconcileCases } from "../src/cases/reconcile-cases";
import { recordEntryCases } from "../src/cases/record-entry-cases";
import { redeliveryCases } from "../src/cases/redelivery-cases";
import { retentionDeadlineCases } from "../src/cases/retention-deadline-cases";
import { retentionStrategyCases } from "../src/cases/retention-strategy-cases";
import { retireCases } from "../src/cases/retire-cases";
import { retryCases } from "../src/cases/retry-cases";
import { routingCases } from "../src/cases/routing-cases";
import { slotCases } from "../src/cases/slot-cases";
import { stopCases } from "../src/cases/stop-cases";
import { topicLimitCases } from "../src/cases/topic-limit-cases";
import { topologyLossCases } from "../src/cases/topology-loss-cases";
import { ContractCaseGroup } from "../src/contract-cases";
import { backlogMutants } from "./group-mutants/backlog-mutants";
import { broadcastDropMutants } from "./group-mutants/broadcast-drop-mutants";
import { broadcastMutants } from "./group-mutants/broadcast-mutants";
import { broadcastRecreationMutants } from "./group-mutants/broadcast-recreation-mutants";
import { byteLimitMutants } from "./group-mutants/byte-limit-mutants";
import { byteLimitRefusalMutants } from "./group-mutants/byte-limit-refusal-mutants";
import { declarationMutants } from "./group-mutants/declaration-mutants";
import { deliveryMutants } from "./group-mutants/delivery-mutants";
import { envelopeMutants } from "./group-mutants/envelope-mutants";
import { fenceMutants } from "./group-mutants/fence-mutants";
import { gapCountMutants } from "./group-mutants/gap-count-mutants";
import { leaseMutants } from "./group-mutants/lease-mutants";
import { lifecycleMutants } from "./group-mutants/lifecycle-mutants";
import { parkRefusalMutants } from "./group-mutants/park-refusal-mutants";
import { parkingMutants } from "./group-mutants/parking-mutants";
import { publishDeduplicationMutants } from "./group-mutants/publish-deduplication-mutants";
import { reconcileMutants } from "./group-mutants/reconcile-mutants";
import { recordEntryMutants } from "./group-mutants/record-entry-mutants";
import { redeliveryMutants } from "./group-mutants/redelivery-mutants";
import { retentionDeadlineMutants } from "./group-mutants/retention-deadline-mutants";
import { retentionStrategyMutants } from "./group-mutants/retention-strategy-mutants";
import { retireMutants } from "./group-mutants/retire-mutants";
import { retryMutants } from "./group-mutants/retry-mutants";
import { routingMutants } from "./group-mutants/routing-mutants";
import { slotMutants } from "./group-mutants/slot-mutants";
import { stopMutants } from "./group-mutants/stop-mutants";
import { topicLimitMutants } from "./group-mutants/topic-limit-mutants";
import { topologyLossMutants } from "./group-mutants/topology-loss-mutants";
import { MutatedCase, mutated } from "./mutated";

export const mutatedCases: Readonly<
	Record<ContractCaseGroup, readonly MutatedCase[]>
> = {
	backlog: mutated(backlogMutants, backlogCases),
	broadcast: mutated(broadcastMutants, broadcastCases),
	"broadcast drop": mutated(broadcastDropMutants, broadcastDropCases),
	"broadcast recreation": mutated(
		broadcastRecreationMutants,
		broadcastRecreationCases,
	),
	"byte limit": mutated(byteLimitMutants, byteLimitCases),
	"byte limit refusal": mutated(byteLimitRefusalMutants, byteLimitRefusalCases),
	declaration: mutated(declarationMutants, declarationCases),
	delivery: mutated(deliveryMutants, deliveryCases),
	envelope: mutated(envelopeMutants, envelopeCases),
	fence: mutated(fenceMutants, fenceCases),
	"gap count": mutated(gapCountMutants, gapCountCases),
	lease: mutated(leaseMutants, leaseCases),
	lifecycle: mutated(lifecycleMutants, lifecycleCases),
	"park refusal": mutated(parkRefusalMutants, parkRefusalCases),
	parking: mutated(parkingMutants, parkingCases),
	"publish deduplication": mutated(
		publishDeduplicationMutants,
		publishDeduplicationCases,
	),
	reconcile: mutated(reconcileMutants, reconcileCases),
	"record entry": mutated(recordEntryMutants, recordEntryCases),
	redelivery: mutated(redeliveryMutants, redeliveryCases),
	"retention deadline": mutated(
		retentionDeadlineMutants,
		retentionDeadlineCases,
	),
	"retention strategy": mutated(
		retentionStrategyMutants,
		retentionStrategyCases,
	),
	retire: mutated(retireMutants, retireCases),
	retry: mutated(retryMutants, retryCases),
	routing: mutated(routingMutants, routingCases),
	slot: mutated(slotMutants, slotCases),
	stop: mutated(stopMutants, stopCases),
	"topic limit": mutated(topicLimitMutants, topicLimitCases),
	"topology loss": mutated(topologyLossMutants, topologyLossCases),
};
