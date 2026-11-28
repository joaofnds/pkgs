/** Deployment-issued metadata binding one stable member to one runtime principal. */
export interface BroadcastGrant {
	readonly authority: string;
	readonly generation: string;
	/** The resolved member's parking address key. */
	readonly member: string;
	readonly issuanceId: string;
	readonly principal: string;
}
