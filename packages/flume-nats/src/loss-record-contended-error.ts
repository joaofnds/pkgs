export class LossRecordContendedError extends Error {
	constructor(readonly subject: string) {
		super(
			`another instance changed the record on \`${subject}\` before each write of a loss`,
		);
		this.name = "LossRecordContendedError";
	}
}
