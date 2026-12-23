import { UnreadableRecordEntryError } from "./unreadable-record-entry-error";

export class UnsupportedRecordVersionError extends UnreadableRecordEntryError {
	readonly reason = "unsupported-record-version";

	constructor(readonly version: number) {
		super(`unsupported record entry version ${version}`);
		this.name = "UnsupportedRecordVersionError";
	}
}
