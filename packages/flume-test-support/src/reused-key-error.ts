export class ReusedKeyError extends Error {
	constructor(
		readonly topic: string,
		readonly key: string,
	) {
		super(`ledger key ${key} was already emitted to ${topic}`);
		this.name = "ReusedKeyError";
	}
}
