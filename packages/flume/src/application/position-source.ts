import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { PresentPosition } from "../ports/topology-store";
import { EndedEntry, PositionRefused } from "./declaration-settlement";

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
