/** No connection the proxy carried gave itself a name the caller asked for. */
export class UnnamedConnectionError extends Error {
	constructor() {
		super("no connection carried a matching name");
		this.name = "UnnamedConnectionError";
	}
}
