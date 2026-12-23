export class UnhandedSettlementError extends Error {
	constructor(readonly messageId: string) {
		super(
			`the replica holds message ${messageId} settled, though no instance was handed it`,
		);
		this.name = "UnhandedSettlementError";
	}
}
