import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class TopologyMismatchError extends InvalidFlumeConfigurationError {
	readonly reason = "manifest-mismatch";

	constructor(field: string, requirement: string) {
		super(field, requirement);
		this.name = "TopologyMismatchError";
	}
}
