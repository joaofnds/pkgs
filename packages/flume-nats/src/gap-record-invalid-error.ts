export class GapRecordInvalidError extends Error {
	constructor(
		readonly subject: string,
		cause?: unknown,
	) {
		super(
			`the record on \`${subject}\` is not a gap record this version can read`,
			{ cause },
		);
		this.name = "GapRecordInvalidError";
	}
}
