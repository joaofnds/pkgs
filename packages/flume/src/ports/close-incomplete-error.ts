export class CloseIncompleteError extends Error {
	readonly outstanding: readonly string[];

	constructor(props: { outstanding: readonly string[]; cause: unknown }) {
		super(
			`close ended before ${props.outstanding.join(", ")} finished closing`,
			{ cause: props.cause },
		);
		this.name = "CloseIncompleteError";
		this.outstanding = Object.freeze([...props.outstanding]);
	}
}
