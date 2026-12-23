import { backlogCases } from "./cases/backlog-cases";
import { broadcastCases } from "./cases/broadcast-cases";
import { broadcastDropCases } from "./cases/broadcast-drop-cases";
import { broadcastRecreationCases } from "./cases/broadcast-recreation-cases";
import { byteLimitCases } from "./cases/byte-limit-cases";
import { byteLimitRefusalCases } from "./cases/byte-limit-refusal-cases";
import { declarationCases } from "./cases/declaration-cases";
import { deliveryCases } from "./cases/delivery-cases";
import { envelopeCases } from "./cases/envelope-cases";
import { fenceCases } from "./cases/fence-cases";
import { gapCountCases } from "./cases/gap-count-cases";
import { leaseCases } from "./cases/lease-cases";
import { lifecycleCases } from "./cases/lifecycle-cases";
import { parkRefusalCases } from "./cases/park-refusal-cases";
import { parkingCases } from "./cases/parking-cases";
import { publishDeduplicationCases } from "./cases/publish-deduplication-cases";
import { reconcileCases } from "./cases/reconcile-cases";
import { recordEntryCases } from "./cases/record-entry-cases";
import { redeliveryCases } from "./cases/redelivery-cases";
import { retentionDeadlineCases } from "./cases/retention-deadline-cases";
import { retentionStrategyCases } from "./cases/retention-strategy-cases";
import { retireCases } from "./cases/retire-cases";
import { retryCases } from "./cases/retry-cases";
import { routingCases } from "./cases/routing-cases";
import { slotCases } from "./cases/slot-cases";
import { stopCases } from "./cases/stop-cases";
import { topicLimitCases } from "./cases/topic-limit-cases";
import { topologyLossCases } from "./cases/topology-loss-cases";
import { ContractCase } from "./contract-case";
import { BrokerProfile } from "./profile";

export type CaseGroups = Readonly<
	Record<string, Readonly<Record<string, ContractCase>>>
>;

export const contractCases = {
	backlog: backlogCases,
	broadcast: broadcastCases,
	"broadcast drop": broadcastDropCases,
	"broadcast recreation": broadcastRecreationCases,
	"byte limit": byteLimitCases,
	"byte limit refusal": byteLimitRefusalCases,
	declaration: declarationCases,
	delivery: deliveryCases,
	envelope: envelopeCases,
	fence: fenceCases,
	"gap count": gapCountCases,
	lease: leaseCases,
	lifecycle: lifecycleCases,
	"park refusal": parkRefusalCases,
	parking: parkingCases,
	"publish deduplication": publishDeduplicationCases,
	reconcile: reconcileCases,
	"record entry": recordEntryCases,
	redelivery: redeliveryCases,
	"retention deadline": retentionDeadlineCases,
	"retention strategy": retentionStrategyCases,
	retire: retireCases,
	retry: retryCases,
	routing: routingCases,
	slot: slotCases,
	stop: stopCases,
	"topic limit": topicLimitCases,
	"topology loss": topologyLossCases,
} satisfies CaseGroups;

export type ContractCaseGroup = keyof typeof contractCases;

export function casesFor({
	capsTopicBytes,
}: Pick<BrokerProfile, "capsTopicBytes">): CaseGroups {
	const {
		"byte limit": limits,
		"byte limit refusal": refusals,
		...shared
	} = contractCases;

	return { ...shared, "byte limit": capsTopicBytes ? limits : refusals };
}
