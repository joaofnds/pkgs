import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import type { Topic } from "../domain/topic";
import type { ReplayAttempt } from "./replay-intent";

export interface ParkingEntry {
	readonly position: string;
	readonly frame?: Uint8Array;
}

export interface ParkingPage {
	readonly entries: readonly ParkingEntry[];
	readonly next?: string;
}

export function parkingPageSize(limit = 32): number {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
		throw new InvalidFlumeConfigurationError(
			"parking.limit",
			"1 to 64 entries",
		);
	return limit;
}

export interface ParkingTransport {
	page(parking: Topic, after?: string, limit?: number): Promise<ParkingPage>;
	read(parking: Topic, position: string): Promise<ParkingEntry | undefined>;
	send(parking: Topic, attempt: ReplayAttempt): Promise<void>;
}
