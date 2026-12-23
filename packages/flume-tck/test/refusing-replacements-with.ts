import { TopologyAlteredBroker } from "../src/topology-altered-broker";
import { RefusedReplacements } from "./refused-replacements";
import { SetUp } from "./set-up";

export function refusingReplacementsWith(refusal: unknown): SetUp {
	return (broker) =>
		new TopologyAlteredBroker(
			broker,
			(store) => new RefusedReplacements(store, refusal),
		);
}
