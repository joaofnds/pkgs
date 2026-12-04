import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class TopologyMismatchError extends InvalidFlumeConfigurationError {
	readonly reason = "manifest-mismatch";

	constructor(props: { field: string; requirement: string }) {
		super(props);
		this.name = "TopologyMismatchError";
	}
}
