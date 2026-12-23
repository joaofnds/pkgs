export class TransactionContendedError extends Error {
	constructor(attempts: number, cause: unknown) {
		super(
			`other writes to the keys it watches aborted a transaction ${attempts} times in a row`,
			{ cause },
		);
		this.name = "TransactionContendedError";
	}
}
