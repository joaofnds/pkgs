/** The replica, once it stopped replicating, held the held event at a delivery count other than the one the holder saw, so a failover to it could not show what the holder finds when a claim made on the old primary is lost. */
export class UnreplicatedDeliveryError extends Error {
	constructor(
		readonly messageId: string,
		readonly deliveryCount: number,
		readonly onReplica: number,
	) {
		super(
			`the replica holds message ${messageId} at delivery count ${onReplica}, not the holder's ${deliveryCount}`,
		);
		this.name = "UnreplicatedDeliveryError";
	}
}
