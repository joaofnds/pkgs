import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopologyLostError } from "../ports/topology-lost-error";
import { TopologyStore } from "../ports/topology-store";
import { EndedEntry, endedWithout, LOST } from "./declaration-settlement";
import { PresentPosition } from "./position-source";

export async function foundOrCreated(
	store: TopologyStore,
	subscription: Subscription,
	start: SubscriptionStart,
): Promise<PresentPosition | EndedEntry> {
	const found = await store.inspectPosition(subscription);
	if (found.kind === "present") return found;

	try {
		await store.createPosition(subscription, start);
	} catch (cause) {
		if (cause instanceof TopologyLostError) return LOST;

		throw cause;
	}

	const created = await store.inspectPosition(subscription);
	if (created.kind === "absent") return endedWithout(created.lost);

	return created;
}
