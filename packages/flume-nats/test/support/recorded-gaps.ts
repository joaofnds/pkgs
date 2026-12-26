import { Topic } from "@joaofnds/flume";
import { StoredMsg } from "@nats-io/jetstream";

import { gapRecordSubject } from "../../src/nats-names";
import { JetStreamInspector } from "./jetstream-inspector";
import { RecordStream } from "./record-stream";

export class RecordedGaps {
	private readonly subject: string;
	private readonly record: RecordStream;

	constructor(
		private readonly inspector: JetStreamInspector,
		topic: Topic,
	) {
		this.subject = gapRecordSubject(topic);
		this.record = new RecordStream(inspector.manager);
	}

	async write(record: unknown): Promise<void> {
		await this.inspector.client.publish(this.subject, JSON.stringify(record));
		await this.untilOlderThan(0);
	}

	async untilOlderThan(ms: number): Promise<void> {
		const written = await this.last();
		await this.record.serverPast(written.time.getTime() + ms);
	}

	async read<T>(): Promise<T> {
		const last = await this.last();
		return last.json<T>();
	}

	private last(): Promise<StoredMsg> {
		return this.record.last(this.subject);
	}
}
