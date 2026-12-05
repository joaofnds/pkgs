import { ConsumerFailureReason } from "./consumer-observation";

export class ConsumerBindingError extends Error {
	constructor(
		readonly reason: ConsumerFailureReason,
		cause: unknown,
	) {
		super(`consumer binding failed: ${reason}`, { cause });
		this.name = "ConsumerBindingError";
	}
}
