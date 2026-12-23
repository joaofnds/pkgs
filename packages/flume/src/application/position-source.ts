import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { PositionResource } from "../ports/topology-store";
import { EndedEntry, PositionRefused } from "./declaration-settlement";

export type PresentPosition = Extract<PositionResource, { kind: "present" }>;

/** A broadcast position belongs to one instance, so an instance that does not start has none to read. */
export const UNREAD_POSITION: PresentPosition = Object.freeze({
	kind: "present",
	settings: [],
});

export type PositionReading = PresentPosition | EndedEntry | PositionRefused;

export interface PositionSource {
	recorded(subscription: Subscription): Promise<PositionReading>;
	unrecorded(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionReading>;
}
