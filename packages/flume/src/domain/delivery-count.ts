import { InvalidDeliveryError } from "./invalid-delivery-error";

export function isDeliveryCount(count: number): boolean {
	return Number.isSafeInteger(count) && count >= 1;
}

export function requireDeliveryCount(count: number): void {
	if (!isDeliveryCount(count)) {
		throw new InvalidDeliveryError({
			field: "count",
			requirement: "a positive safe integer",
		});
	}
}
