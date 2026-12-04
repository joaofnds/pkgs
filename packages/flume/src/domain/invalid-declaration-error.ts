import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class InvalidDeclarationError extends InvalidFlumeConfigurationError {
	constructor(props: { field: string; requirement: string }) {
		super(props);
		this.name = "InvalidDeclarationError";
	}
}
