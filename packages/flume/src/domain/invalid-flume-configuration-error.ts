export class InvalidFlumeConfigurationError extends Error {
	constructor(
		readonly field: string,
		readonly requirement: string,
	) {
		super(`${field} must be ${requirement}`);
		this.name = "InvalidFlumeConfigurationError";
	}
}
