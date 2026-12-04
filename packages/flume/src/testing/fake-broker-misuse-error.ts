export type FakeBrokerMisuse =
	| "fresh-redelivery-count"
	| "unregistered-consumer"
	| "stopped-consumer"
	| "foreign-parking-destination"
	| "instance-connected"
	| "instance-not-connected";

export class FakeBrokerMisuseError extends Error {
	constructor(
		readonly misuse: FakeBrokerMisuse,
		readonly subject: string,
	) {
		super(`fake broker misuse ${misuse} for ${subject}`);
		this.name = "FakeBrokerMisuseError";
	}
}
