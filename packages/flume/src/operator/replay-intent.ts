import { createHash } from "node:crypto";

export interface ReplayRequest {
	readonly requestId: string;
	readonly episode: string;
	readonly destination: string;
	readonly eventId: string;
	readonly bodyHash: string;
}

export type ReplayOutcome = "confirmed" | "unknown" | "refused" | "rejected";
export interface ReplayIntent extends ReplayRequest {
	readonly id: string;
	readonly policyRevision: string;
	readonly state: "pending" | "exhausted" | "confirmed" | "discarded";
	readonly attempts: number;
	readonly deadline: number;
	readonly nextEligibleAt: number;
	readonly possiblePublication: boolean;
	readonly lastOutcome: ReplayOutcome | null;
	readonly receiptExpiresAt: number | null;
}

export interface ReplayAttempt {
	readonly id: string;
	readonly destination: string;
	readonly eventId: string;
	readonly body: Uint8Array;
	readonly deadline: number;
	/** Invoke immediately at the physical send. A logical timeout must not resolve retired. */
	submit(native: () => ReplayNativeSend): Promise<void>;
}

export interface ReplayNativeSend {
	readonly outcome: Promise<ReplayOutcome>;
	/** Settles only when the underlying transport has released the native request. */
	readonly retired: Promise<void>;
}

export function replayBodyHash(body: Uint8Array): string {
	return createHash("sha256").update(body).digest("hex");
}

export function replayIntentId(request: ReplayRequest): string {
	for (const field of [
		"episode",
		"destination",
		"requestId",
		"eventId",
	] as const) {
		const value = request[field];
		if (
			typeof value !== "string" ||
			!value ||
			!value.isWellFormed() ||
			Buffer.byteLength(value) > 4096
		)
			throw new Error(`invalid replay ${field}`);
	}
	if (
		typeof request.bodyHash !== "string" ||
		!/^[0-9a-f]{64}$/.test(request.bodyHash)
	)
		throw new Error("invalid replay body hash");
	return createHash("sha256")
		.update(
			JSON.stringify([request.episode, request.destination, request.requestId]),
		)
		.digest("hex");
}
