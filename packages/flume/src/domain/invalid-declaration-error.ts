import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export class InvalidDeclarationError extends InvalidFlumeConfigurationError {
	constructor(props: { readonly field: string; readonly requirement: string }) {
		super(props);
		this.name = "InvalidDeclarationError";
	}
}
