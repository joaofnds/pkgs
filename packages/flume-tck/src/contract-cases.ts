import { backlogCases } from "./cases/backlog-cases";
import { broadcastCases } from "./cases/broadcast-cases";
import { declarationCases } from "./cases/declaration-cases";
import { deliveryCases } from "./cases/delivery-cases";
import { envelopeCases } from "./cases/envelope-cases";
import { fenceCases } from "./cases/fence-cases";
import { exactGapCountCases } from "./cases/gap-count-cases";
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
import { skeletonCases } from "./cases/skeleton-cases";
import { slotCases } from "./cases/slot-cases";
import { stopCases } from "./cases/stop-cases";
import { byteLimitCases, topicLimitCases } from "./cases/topic-limit-cases";
import { topologyLossCases } from "./cases/topology-loss-cases";

export const contractCases = {
	...backlogCases,
	...broadcastCases,
	...declarationCases,
	...deliveryCases,
	...envelopeCases,
	...fenceCases,
	...exactGapCountCases,
	...leaseCases,
	...parkRefusalCases,
	...parkingCases,
	...publishDeduplicationCases,
	...lifecycleCases,
	...reconcileCases,
	...recordEntryCases,
	...redeliveryCases,
	...retentionDeadlineCases,
	...retentionStrategyCases,
	...retireCases,
	...retryCases,
	...routingCases,
	...skeletonCases,
	...slotCases,
	...stopCases,
	...topicLimitCases,
	...byteLimitCases,
	...topologyLossCases,
};

export type ContractCaseName = keyof typeof contractCases;
