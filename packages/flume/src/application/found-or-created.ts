import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopologyLostError } from "../ports/topology-lost-error";
import { PresentPosition, TopologyStore } from "../ports/topology-store";
import { ended, EndedEntry } from "./entry-outcome";

export async function foundOrCreated(
	store: TopologyStore,
	subscription: Subscription,
	start: SubscriptionStart,
): Promise<PresentPosition | EndedEntry> {
	const found = await store.inspectPosition(subscription);
	if (found.kind === "present") return found;

	try {
		return await store.createPosition(subscription, start);
	} catch (cause) {
		if (cause instanceof TopologyLostError) {
			return ended({ reason: "lost", lost: cause.lost });
		}

		throw cause;
	}
}
