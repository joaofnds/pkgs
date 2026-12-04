export class UnquietLedgerError extends Error {
	constructor(readonly quietFor: number) {
		super(
			`the ledger's evidence did not stay complete for ${quietFor} ms before its deadline`,
		);
		this.name = "UnquietLedgerError";
	}
}
