export class NotAJetStreamDeliveryError extends Error {
	constructor(readonly reply: string) {
		super(
			`reply subject \`${reply}\` is not a JetStream acknowledgement subject`,
		);
		this.name = "NotAJetStreamDeliveryError";
	}
}
