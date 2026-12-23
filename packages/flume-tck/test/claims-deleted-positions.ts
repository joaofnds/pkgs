import { Decorate } from "./mutant";
import { ClaimsDeletedPositions } from "./mutants/claims-deleted-positions";
import { topologyMutant } from "./topology-mutant";

export function claimsDeletedPositions(): Decorate {
	const claimed = new Set<string>();

	return topologyMutant((store) => new ClaimsDeletedPositions(store, claimed));
}
