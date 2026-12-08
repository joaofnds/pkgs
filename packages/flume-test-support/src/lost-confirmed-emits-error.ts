export class LostConfirmedEmitsError extends Error {
	constructor(readonly keys: readonly string[]) {
		super(
			`emits confirmed with a replica before the failover are missing from the new primary: ${keys.join(", ")}`,
		);
		this.name = "LostConfirmedEmitsError";
	}
}
