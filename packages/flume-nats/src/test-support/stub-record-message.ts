export class StubRecordMessage {
	readonly subject = "flume_topology.gaps.orders";

	constructor(private readonly text: string) {}

	json<T>(): T {
		return JSON.parse(this.text);
	}
}
