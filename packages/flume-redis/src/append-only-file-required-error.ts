export class AppendOnlyFileRequiredError extends Error {
	constructor() {
		super(
			'confirm: "disk" waits for the server\'s append-only file, and the server runs with appendonly no, so no emit would ever be confirmed',
		);
		this.name = "AppendOnlyFileRequiredError";
	}
}
