import { StreamLookup } from "../publish-failure";

export function lookupAnswering(info: () => Promise<unknown>): StreamLookup {
	return { info };
}
