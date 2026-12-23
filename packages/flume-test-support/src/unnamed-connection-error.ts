export class UnnamedConnectionError extends Error {
	constructor() {
		super("no connection carried a matching name");
		this.name = "UnnamedConnectionError";
	}
}
