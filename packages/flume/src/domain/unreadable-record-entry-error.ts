export abstract class UnreadableRecordEntryError extends Error {
	abstract readonly reason: "invalid-record" | "unsupported-record-version";
}
