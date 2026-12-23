export class UnreplicatedDeliveryError extends Error {
	readonly messageId: string;
	readonly deliveryCount: number;
	readonly onReplica: number;

	constructor(props: {
		readonly messageId: string;
		readonly deliveryCount: number;
		readonly onReplica: number;
	}) {
		super(
			`the replica holds message ${props.messageId} at delivery count ${props.onReplica}, not the holder's ${props.deliveryCount}`,
		);
		this.name = "UnreplicatedDeliveryError";
		this.messageId = props.messageId;
		this.deliveryCount = props.deliveryCount;
		this.onReplica = props.onReplica;
	}
}
