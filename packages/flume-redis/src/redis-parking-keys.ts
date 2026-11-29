import { createHash } from "node:crypto";

export function parkingRecordKey(state: string, slot: number) {
	return `${state}:record:${slot}`;
}

export function parkingFenceKey(state: string, slot: number) {
	return `${state}:slot:${slot}`;
}

export function parkingProofKey(state: string, slot: number) {
	return `${state}:proof:${slot}`;
}

export function parkingAttemptKey(state: string) {
	return `${state}:attempt`;
}

export function parkingRecoveryKey(state: string) {
	return `${state}:slot:recovery`;
}

export function parkingStripeAt(state: string, index: number) {
	return `${state}:stripe:${index}`;
}

export interface ParkingDirectory {
	readonly state: string;
	readonly revision: string;
	readonly limit: number;
}

/** Competing reservations for one source must watch the same key, whichever free slot they select. */
export function parkingStripeKey(
	{ state, limit }: Pick<ParkingDirectory, "state" | "limit">,
	operation: string,
) {
	const hash = createHash("sha256").update(operation).digest();
	return parkingStripeAt(state, hash.readUInt32BE(0) % limit);
}

export function parkingStartSlot({
	consumer,
	operation,
	limit,
}: {
	consumer: string;
	operation: string;
	limit: number;
}) {
	const hash = createHash("sha256").update(consumer).update(operation).digest();
	return hash.readUInt32BE(0) % limit;
}

export function parkingRecordKeys(state: string, limit: number) {
	return Array.from({ length: limit }, (_, slot) =>
		parkingRecordKey(state, slot),
	);
}
