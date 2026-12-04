export class InvalidRecordEntryError extends Error {
	constructor(
		readonly field: string,
		cause?: unknown,
	) {
		super(`invalid record entry ${field}`, { cause });
		this.name = "InvalidRecordEntryError";
	}
}
