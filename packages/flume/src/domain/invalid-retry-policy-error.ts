import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class InvalidRetryPolicyError extends InvalidFlumeConfigurationError {
	constructor(min: number, max: number) {
		super(
			"subscription.maxAttempts",
			`an integer from ${min} through ${max} attempts`,
		);
		this.name = "InvalidRetryPolicyError";
	}
}
