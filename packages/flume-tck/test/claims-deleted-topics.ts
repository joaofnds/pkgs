import { Decorate } from "./mutant";
import { ClaimsDeletedTopics } from "./mutants/claims-deleted-topics";
import { topologyMutant } from "./topology-mutant";

export function claimsDeletedTopics(): Decorate {
	const claimed = new Set<string>();

	return topologyMutant((store) => new ClaimsDeletedTopics(store, claimed));
}
