import { RecordMessage } from "../gap-record";

export class StubRecordMessage implements RecordMessage {
	readonly subject = "flume_topology.gaps.orders";

	constructor(private readonly text: string) {}

	json<T>(): T {
		return JSON.parse(this.text);
	}
}
