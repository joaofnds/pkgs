import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { SubscriptionAddress } from "../domain/subscription-address";
import { Bytes } from "./codec";
import { StoredEntry } from "./topology-store";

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

/** A subscription's record entries as the broker holds them when a redrive moves its batch. */
export interface RedrivenEntries {
	readonly topic: StoredEntry;
	readonly subscription: StoredEntry;
}

/** What a redrive does with one parked entry: send `envelope` back to the subscription, or leave the entry parked. */
export type RedriveChoice =
	| { readonly kind: "move"; readonly envelope: Bytes }
	| { readonly kind: "skip" };

export interface RedriveRules {
	/** Throws to refuse the redrive, given the entries its move is checked against. */
	admit(entries: RedrivenEntries): void;
	choose(entry: ParkedEntry): RedriveChoice;
}

/** What a redrive did with the page it read. */
export interface RedriveOutcome {
	readonly moved: number;
	readonly skipped: readonly ParkedEntry[];
	/** The position of the last entry the page read, moved or skipped; absent when it read none. */
	readonly last?: string;
}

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

/** The refusal of an `after` that names no position the broker lists. */
export function unlistedPosition(): InvalidFlumeConfigurationError {
	return new InvalidFlumeConfigurationError({
		field: "parked.after",
		requirement: "a position a listing returned",
	});
}
