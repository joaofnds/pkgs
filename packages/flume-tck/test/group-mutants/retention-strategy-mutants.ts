import { retentionStrategyCases } from "../../src/cases/retention-strategy-cases";
import { StoreWithServerTimeAhead } from "../../src/store-with-server-time-ahead";
import { Mutant } from "../mutant";
import { acknowledgesOnDelivery } from "../mutants/acknowledges-on-delivery";
import { CreatesTopicsWithStrategy } from "../mutants/creates-topics-with-strategy";
import { topologyMutant } from "../topology-mutant";

const MINUTE_MS = 60_000;

export const retentionStrategyMutants: Record<
	keyof typeof retentionStrategyCases,
	Mutant
> = {
	"removes a message from an untilAcknowledged topic once every subscription acknowledged it":
		{
			decorator: () =>
				topologyMutant(
					(store) => new CreatesTopicsWithStrategy(store, "window"),
				),
			failsOn: "the topic holds 0 messages",
		},
	"keeps a message on an untilAcknowledged topic while one of its subscriptions holds it":
		{
			decorator: () => acknowledgesOnDelivery,
			failsOn:
				"an untilAcknowledged topic keeps a message one subscription still holds",
		},
	"keeps an acknowledged message on a window topic": {
		decorator: () =>
			topologyMutant(
				(store) => new CreatesTopicsWithStrategy(store, "untilAcknowledged"),
			),
		failsOn: "a window topic keeps a message every subscription acknowledged",
	},
	"keeps nothing on an untilAcknowledged topic no subscription reads": {
		decorator: () =>
			topologyMutant((store) => new CreatesTopicsWithStrategy(store, "window")),
		failsOn: "the topic holds 0 messages",
	},
	"keeps every message inside its age on a window topic no subscription reads":
		{
			decorator: () =>
				topologyMutant(
					(store) => new CreatesTopicsWithStrategy(store, "untilAcknowledged"),
				),
			failsOn:
				"a window topic keeps every message inside its age while no subscription reads it",
		},
	"keeps every message inside its age by the server's clock while the instance's clock runs ten minutes ahead":
		{
			decorator: () =>
				topologyMutant(
					(store) => new StoreWithServerTimeAhead(store, MINUTE_MS),
				),
			failsOn:
				"a window topic keeps every message the server's clock holds inside its age, whatever the instance's clock reads",
		},
};
