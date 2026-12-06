export class UnreadableMemoryInfoError extends Error {
	readonly field: string;

	constructor(field: string) {
		super(
			`the server's INFO memory section has no readable ${field}, so flume cannot tell when the server nears its maxmemory`,
		);
		this.name = "UnreadableMemoryInfoError";
		this.field = field;
	}
}
