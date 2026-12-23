import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Bytes } from "./codec";
import { StoredEntry } from "./topology-store";

export interface ParkingPage {
	readonly limit: number;
	readonly after?: string;
}

export type ParkedEntry =
	| { readonly kind: "frame"; readonly position: string; readonly frame: Bytes }
	| {
			readonly kind: "unreadable";
			readonly position: string;
			readonly error: Error;
	  };

export interface RedrivenEntries {
	readonly topic: StoredEntry;
	readonly subscription: StoredEntry;
}

export type RedriveChoice =
	| { readonly kind: "move"; readonly envelope: Bytes }
	| { readonly kind: "skip" };

export interface RedriveRules {
	/** Throws to refuse the redrive, given the entries its move is checked against. */
	admit(entries: RedrivenEntries): void;
	choose(entry: ParkedEntry): RedriveChoice;
}

export interface RedriveOutcome {
	readonly moved: number;
	readonly skipped: readonly ParkedEntry[];
}

/** Each call settles within a bound of the adapter's own, whatever its signal does. */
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
	/**
	 * Moves each entry of the page that `rules` choose to the subscription's
	 * redrive route, which only that subscription reads, and deletes it from
	 * the parking, each entry once however many redrives overlap. Rejects
	 * with what `rules.admit` throws, moving nothing, with
	 * `TopologyLostError` when the redrive route is gone or either stream
	 * holds something else, with `TopologyWriteRefusedError` when the broker
	 * refuses the move for a cause that clears by itself or leaves it
	 * unanswered, and otherwise as `list` does. A move already sent when the
	 * signal aborts still runs to its end.
	 */
	redrive(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		rules: RedriveRules,
		signal: AbortSignal,
	): Promise<RedriveOutcome>;
}

export function unlistedPosition(): InvalidFlumeConfigurationError {
	return new InvalidFlumeConfigurationError({
		field: "parked.after",
		requirement: "a position a listing returned",
	});
}
