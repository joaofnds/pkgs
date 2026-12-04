export class BroadcastIdentityError extends Error {
	constructor(
		readonly topic: string,
		readonly subscription: string,
	) {
		super(
			`broadcast evidence for ${subscription} on ${topic} requires an explicit instanceId`,
		);
		this.name = "BroadcastIdentityError";
	}
}
