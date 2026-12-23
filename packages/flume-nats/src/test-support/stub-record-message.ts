/** A stored record message holding `text`, whatever it is. */
export class StubRecordMessage {
	readonly subject = "flume_topology.gaps.orders";

	constructor(private readonly text: string) {}

	json<T>(): T {
		return JSON.parse(this.text);
	}
}
