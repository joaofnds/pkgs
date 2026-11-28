import { InvalidFlumeConfigurationError } from "@joaofnds/flume";

export class UnsupportedRetryDelayError extends InvalidFlumeConfigurationError {
	readonly reason = "unsupported-capability";
	constructor() {
		super(
			"redis.subscription.retryDelay",
			"native group reclaim only; remove the per-message retry policy",
		);
		this.name = "UnsupportedRetryDelayError";
	}
}
