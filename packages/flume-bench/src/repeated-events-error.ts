export class RepeatedEventsError extends Error {
	override readonly name = "RepeatedEventsError";

	constructor(readonly repeated: readonly number[]) {
		super(`events were handled again: ${repeated.join(", ")}`);
	}
}
