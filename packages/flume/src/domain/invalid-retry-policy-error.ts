import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class InvalidRetryPolicyError extends InvalidFlumeConfigurationError {
	constructor(field = "subscription.maxAttempts") {
		super(field, "an integer from 1 through 20 attempts");
		this.name = "InvalidRetryPolicyError";
	}
}
