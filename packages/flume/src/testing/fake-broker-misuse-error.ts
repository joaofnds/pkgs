export type FakeBrokerMisuse =
	| "fresh-redelivery-count"
	| "unregistered-consumer"
	| "stopped-consumer"
	| "delivered-while-disconnected"
	| "foreign-parking-destination"
	| "instance-connected"
	| "instance-not-connected"
	| "declared-while-disconnected"
	| "closed-with-running-consumers";

export class FakeBrokerMisuseError extends Error {
	constructor(
		readonly misuse: FakeBrokerMisuse,
		readonly subject: string,
	) {
		super(`fake broker misuse ${misuse} for ${subject}`);
		this.name = "FakeBrokerMisuseError";
	}
}
