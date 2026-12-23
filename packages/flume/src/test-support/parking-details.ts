import { ParkingDetails } from "../domain/dead-letter";
import { ParkingAddress } from "../index";

export function parkingDetails(
	destination: ParkingAddress,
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
