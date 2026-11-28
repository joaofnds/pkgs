export class InvalidDeliveryError extends Error {
	constructor(
		readonly field: string,
		readonly requirement: string,
	) {
		super(`Delivery ${field} must be ${requirement}`);
		this.name = "InvalidDeliveryError";
	}
}
