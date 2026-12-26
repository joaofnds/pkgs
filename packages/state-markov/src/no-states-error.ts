export class NoStatesError extends Error {
	constructor() {
		super("the spec has no states, so there is none to start at");
		this.name = "NoStatesError";
	}
}
