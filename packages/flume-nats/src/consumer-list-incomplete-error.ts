/** The server listed only part of a stream's consumers. `missing` names each one whose server did not answer, and is empty when the list changed between two of its pages. */
export class ConsumerListIncompleteError extends Error {
	readonly stream: string;
	readonly missing: readonly string[];

	constructor(stream: string, missing: readonly string[]) {
		super(`The server listed only part of the consumers of ${stream}`);
		this.name = "ConsumerListIncompleteError";
		this.stream = stream;
		this.missing = missing;
	}
}
