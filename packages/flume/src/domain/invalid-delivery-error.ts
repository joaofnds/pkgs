export class InvalidDeliveryError extends Error {
	readonly field: string;
	readonly requirement: string;

	constructor(props: { field: string; requirement: string }) {
		super(`Delivery ${props.field} must be ${props.requirement}`);
		this.name = "InvalidDeliveryError";
		this.field = props.field;
		this.requirement = props.requirement;
	}
}
