/** Throw it from a handler to park the event without another attempt. */
export class PermanentFailure extends Error {
	override readonly name = "PermanentFailure";
}
