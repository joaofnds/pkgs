import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class TopologyMismatchError extends InvalidFlumeConfigurationError {
	constructor(props: { readonly field: string; readonly requirement: string }) {
		super(props);
		this.name = "TopologyMismatchError";
	}
}
