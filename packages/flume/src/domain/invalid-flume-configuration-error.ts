export class InvalidFlumeConfigurationError extends Error {
	readonly field: string;
	readonly requirement: string;

	constructor(props: { readonly field: string; readonly requirement: string }) {
		super(`${props.field} must be ${props.requirement}`);
		this.name = "InvalidFlumeConfigurationError";
		this.field = props.field;
		this.requirement = props.requirement;
	}
}
