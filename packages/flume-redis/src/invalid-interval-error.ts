import { InvalidFlumeConfigurationError } from "@joaofnds/flume";

export class InvalidIntervalError extends InvalidFlumeConfigurationError {
	constructor(
		readonly option: string,
		readonly value: number,
		readonly maximum = Number.MAX_SAFE_INTEGER,
		readonly minimum = 1,
	) {
		super(
			option,
			`an integer from ${minimum} through ${maximum} milliseconds, got ${value}`,
		);
		this.name = "InvalidIntervalError";
	}
}
