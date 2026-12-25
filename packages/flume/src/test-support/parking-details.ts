import { SubscriptionAddress } from "../adapter";
import { ParkingDetails } from "../domain/dead-letter";

export function parkingDetails(
	destination: SubscriptionAddress,
	overrides: Partial<ParkingDetails> = {},
): ParkingDetails {
	return {
		source: { cause: "exhausted" },
		destination,
		deliveryCount: 2,
		parkedAt: new Date(42),
		...overrides,
	};
}
