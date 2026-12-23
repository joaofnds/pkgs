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
