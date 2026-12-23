import { retentionDeadlineCases } from "../../src/cases/retention-deadline-cases";
import { StoreWithServerTimeAhead } from "../../src/store-with-server-time-ahead";
import { Mutant } from "../mutant";
import { ReadsEveryRouteAsTopic } from "../mutants/reads-every-route-as-topic";
import { RefusesEveryAck } from "../mutants/refuses-every-ack";
import { StampsAnHourLate } from "../mutants/stamps-an-hour-late";
import { topologyMutant } from "../topology-mutant";

const MINUTE_MS = 60_000;

export const retentionDeadlineMutants: Record<
	keyof typeof retentionDeadlineCases,
	Mutant
> = {
	"parks a failing delivery as retention-deadline when its message is too close to its topic's age for a retry":
		{
			decorator: () => (healthy) => new StampsAnHourLate(healthy),
			failsOn:
				"the handler runs once, then the delivery parks as retention-deadline",
		},
	"acknowledges a delivery whose handler succeeds when its message is close to its topic's age":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the delivery settles or is retried",
		},
	"retries a failing delivery its topic's age leaves time for, measured on the server's clock while the instance's clock runs ahead":
		{
			decorator: () =>
				topologyMutant(
					(store) => new StoreWithServerTimeAhead(store, MINUTE_MS),
				),
			failsOn:
				"the failed delivery is retried and its retry acknowledged, not parked",
		},
	"retries a failing redriven delivery whatever its topic's age, since its redrive route has none":
		{
			decorator: () => (healthy) => new ReadsEveryRouteAsTopic(healthy),
			failsOn:
				"the redriven delivery is retried and its retry acknowledged, not parked again",
		},
};
