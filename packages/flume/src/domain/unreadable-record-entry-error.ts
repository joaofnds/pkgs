/** A record entry this version of flume cannot read, which an instance of another version may. */
export abstract class UnreadableRecordEntryError extends Error {
	abstract readonly reason: "invalid-record" | "unsupported-record-version";
}
