export class InvalidEventIdError extends Error {
	constructor(
		readonly id: unknown,
		readonly maxLength: number,
	) {
		super(
			`event id must be 1 to ${maxLength} printable ASCII characters (0x21 to 0x7E)`,
		);
		this.name = "InvalidEventIdError";
	}
}
