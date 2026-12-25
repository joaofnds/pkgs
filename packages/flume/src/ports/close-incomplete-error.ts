export class CloseIncompleteError extends Error {
	readonly outstanding: readonly string[];

	constructor(props: {
		readonly outstanding: readonly string[];
		readonly cause: unknown;
	}) {
		super(
			`close ended before ${props.outstanding.join(", ")} finished closing`,
			{ cause: props.cause },
		);
		this.name = "CloseIncompleteError";
		this.outstanding = Object.freeze(Array.from(props.outstanding));
	}
}
