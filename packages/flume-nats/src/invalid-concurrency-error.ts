import { InvalidFlumeConfigurationError } from "@joaofnds/flume";

export class InvalidConcurrencyError extends InvalidFlumeConfigurationError {
	constructor(concurrency: number) {
		super(
			"nats.concurrency",
			`a safe integer from 1 through 16, got ${concurrency}`,
		);
		this.name = "InvalidConcurrencyError";
	}
}
