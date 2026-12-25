import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { PresentPosition } from "../ports/topology-store";
import { EndedEntry, WaitingEntry } from "./entry-outcome";

export type PositionReading = PresentPosition | EndedEntry | WaitingEntry;

export interface PositionSource {
	provideForRecorded(subscription: Subscription): Promise<PositionReading>;
	provideForNew(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionReading>;
}
