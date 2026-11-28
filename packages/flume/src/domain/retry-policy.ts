import { InvalidRetryPolicyError } from "./invalid-retry-policy-error";

export const DEFAULT_MAX_ATTEMPTS = 5;

export class RetryPolicy {
	readonly maxAttempts: number;

	constructor({ maxAttempts }: { maxAttempts: number }) {
		if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
			throw new InvalidRetryPolicyError(maxAttempts);
		}
		this.maxAttempts = maxAttempts;
	}

	exhaustedBy(deliveryCount: number): boolean {
		return deliveryCount > this.maxAttempts;
	}
}
