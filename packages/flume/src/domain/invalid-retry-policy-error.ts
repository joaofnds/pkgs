import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class InvalidRetryPolicyError extends InvalidFlumeConfigurationError {
	constructor(props: { minimum: number; maximum: number }) {
		super({
			field: "subscription.maxAttempts",
			requirement: `an integer from ${props.minimum} through ${props.maximum} attempts`,
		});
		this.name = "InvalidRetryPolicyError";
	}
}
