import { InvalidFlumeConfigurationError } from "@joaofnds/flume";

export class InvalidIdleTimeError extends InvalidFlumeConfigurationError {
	constructor(
		readonly option: string,
		readonly value: number,
	) {
		super(
			option,
			`an integer from 15000 through 120000 milliseconds, got ${value}`,
		);
		this.name = "InvalidIdleTimeError";
	}
}
