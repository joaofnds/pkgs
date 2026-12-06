export class GapRecordInvalidError extends Error {
	constructor(readonly subject: string) {
		super(
			`the record on \`${subject}\` is not a gap record this version can read`,
		);
		this.name = "GapRecordInvalidError";
	}
}
