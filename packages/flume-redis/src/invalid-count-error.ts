export class InvalidCountError extends Error {
	constructor(
		readonly option: string,
		readonly value: number,
		readonly maximum: number,
	) {
		super(
			`${option} must be an integer from 1 through ${maximum}, got ${value}`,
		);
		this.name = "InvalidCountError";
	}
}
