export class SettlementUnconfirmedError extends Error {
	constructor(cause?: unknown) {
		super("The broker did not confirm settlement of this entry", { cause });
		this.name = "SettlementUnconfirmedError";
	}
}
