import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Bytes } from "./codec";

/** A page of a subscription's parked entries, oldest first. */
export interface ParkingPage {
	readonly limit: number;
	/** A position an earlier page listed; the page starts after it. */
	readonly after?: string;
}

/** A stored parking record: its frame, or why the broker's record holds none. */
export type ParkedEntry =
	| { readonly kind: "frame"; readonly position: string; readonly frame: Bytes }
	| {
			readonly kind: "unreadable";
			readonly position: string;
			readonly error: Error;
	  };

export interface ParkingStore {
	/**
	 * Rejects with `InvalidFlumeConfigurationError` when `after` is not a
	 * position this broker lists, with `TopologyReadRefusedError` while the
	 * broker is disconnected or denies the read, and with the signal's reason
	 * once it aborts.
	 */
	list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]>;
}

/** The refusal of an `after` that names no position the broker lists. */
export function unlistedPosition(): InvalidFlumeConfigurationError {
	return new InvalidFlumeConfigurationError({
		field: "parked.after",
		requirement: "a position a listing returned",
	});
}
