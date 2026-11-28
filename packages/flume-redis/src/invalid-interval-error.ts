export class InvalidIntervalError extends Error {
	constructor(
		readonly option: string,
		readonly value: number,
		readonly maximum = Number.MAX_SAFE_INTEGER,
	) {
		super(
			`${option} must be an integer between 1 and ${maximum} milliseconds, got ${value}`,
		);
		this.name = "InvalidIntervalError";
	}
}
