export class ForeignParkingDestinationError extends Error {
	constructor(readonly destination: string) {
		super(`parking destination ${destination} is not the subscription's`);
		this.name = "ForeignParkingDestinationError";
	}
}
