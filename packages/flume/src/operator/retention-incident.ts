import type { TopologyCommand } from "./deployment-journal";
import type { EndpointFence } from "./endpoint-fence";

export interface PendingRetention extends TopologyCommand {
	readonly authority: string;
	readonly operationId: string;
	readonly intent: string;
	readonly checkpoint?: string;
}

export type RetentionFenceReceipt = EndpointFence;

/** The infrastructure owner binds the saved cutoff to the original broker resources,
 * submitting credentials and every endpoint capable of accepting the pending request. */
export interface RetentionRequestFence {
	inventory(command: PendingRetention): Promise<RetentionFenceReceipt>;
	/** Permanently revoke the submitting authority and retire in-flight requests.
	 * Repeating this operation with the saved inventory must be safe after a crash. */
	retire(
		command: PendingRetention,
		inventory: RetentionFenceReceipt,
	): Promise<void>;
	verify(
		command: PendingRetention,
		inventory: RetentionFenceReceipt,
	): Promise<RetentionFenceReceipt>;
}

export interface RetiredRetention {
	readonly command: PendingRetention;
	readonly outcome: "unknown";
	readonly inventory: RetentionFenceReceipt;
	readonly fence: RetentionFenceReceipt;
}
