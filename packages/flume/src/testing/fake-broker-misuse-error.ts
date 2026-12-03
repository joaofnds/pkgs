export type FakeBrokerMisuse =
	"fresh-redelivery-count" | "unregistered-consumer" | "stopped-consumer";

export class FakeBrokerMisuseError extends Error {
	constructor(
		readonly misuse: FakeBrokerMisuse,
		readonly subscription: string,
	) {
		super(`fake broker misuse ${misuse} for ${subscription}`);
		this.name = "FakeBrokerMisuseError";
	}
}
