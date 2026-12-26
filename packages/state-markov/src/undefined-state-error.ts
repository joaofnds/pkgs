export class UndefinedStateError extends Error {
	constructor(readonly state: string) {
		super(
			`undefined state '${state}'. Make sure to declare it as a top-level key`,
		);
		this.name = "UndefinedStateError";
	}
}
