import { UnreadableRecordEntryError } from "./unreadable-record-entry-error";

export class InvalidRecordEntryError extends UnreadableRecordEntryError {
	readonly reason = "invalid-record";

	constructor(
		readonly field: string,
		cause?: unknown,
	) {
		super(`invalid record entry ${field}`, { cause });
		this.name = "InvalidRecordEntryError";
	}
}
