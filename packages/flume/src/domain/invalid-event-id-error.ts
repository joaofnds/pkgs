import { shownValue } from "./shown-value";

export class InvalidEventIdError extends Error {
	constructor(
		readonly id: unknown,
		readonly maxLength: number,
	) {
		super(
			`${shownValue(id)} is not an event id: it must be 1 to ${maxLength} printable ASCII characters (0x21 to 0x7E)`,
		);
		this.name = "InvalidEventIdError";
	}
}
