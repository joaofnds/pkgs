import { SystemClock, Topic } from "@joaofnds/flume";
import { pollUntil } from "@joaofnds/flume-test-support";
import { AckPolicy, DeliverPolicy } from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import { topicStreamName, topicSubject } from "../../src/nats-names";
import { JetStreamInspector } from "./jetstream-inspector";
import { RecordStream } from "./record-stream";
import { storedAtServerMs } from "./stored-at-server-ms";
import { uniqueTestTopic } from "./unique-test-topic";

export const AGED_OUT_AFTER_MS = 1_000;
export const STORED = 5;
const KEPT_FROM = 4;
const PUBLISH_BATCH = 1_000;
const systemClock = new SystemClock();

export class SweptTopic {
	readonly stream: string;
	private readonly subject: string;
	private readonly record: RecordStream;

	constructor(
		private readonly inspector: JetStreamInspector,
		readonly topic: Topic = uniqueTestTopic().topic,
	) {
		this.stream = topicStreamName(topic);
		this.subject = topicSubject(topic);
		this.record = new RecordStream(inspector.manager);
	}

	async create(): Promise<void> {
		await this.inspector.manager.streams.add({
			name: this.stream,
			subjects: [this.subject],
		});
	}

	async store(): Promise<number> {
		await this.create();

		for (let message = 1; message <= STORED; message += 1) {
			await this.publish(message);
			await this.record.serverPast(await this.storedAt(message));
		}

		return this.storedAt(KEPT_FROM);
	}

	async storeBacklog(count: number): Promise<number> {
		await this.create();

		for (let from = 1; from <= count; from += PUBLISH_BATCH) {
			const batch = Math.min(PUBLISH_BATCH, count - from + 1);

			await Promise.all(
				Array.from({ length: batch }, (_, index) => this.publish(from + index)),
			);
		}

		const storedAtMs = await this.storedAt(count);
		return storedAtMs + 1;
	}

	async publish(message: number): Promise<void> {
		await this.inspector.client.publish(this.subject, `${message}`);
	}

	storedAt(sequence: number): Promise<number> {
		return storedAtServerMs(this.inspector.manager, this.stream, sequence);
	}

	async remaining(): Promise<number[]> {
		const info = await this.inspector.manager.streams.info(this.stream);
		if (info.state.messages === 0) return [];

		return Array.from(
			{ length: info.state.last_seq - info.state.first_seq + 1 },
			(_, index) => info.state.first_seq + index,
		);
	}

	async addConsumer(name: string): Promise<void> {
		await this.inspector.manager.consumers.add(this.stream, {
			durable_name: name,
			ack_policy: AckPolicy.Explicit,
			deliver_policy: DeliverPolicy.All,
		});
	}

	async allowDirectReads(): Promise<void> {
		await this.inspector.manager.streams.update(this.stream, {
			allow_direct: true,
		});
	}

	async limitTo(messages: number): Promise<void> {
		await this.inspector.manager.streams.update(this.stream, {
			subjects: [this.subject],
			max_msgs: messages,
		});
	}

	async ageOut(): Promise<void> {
		const config = { subjects: [this.subject] };

		await this.inspector.manager.streams.update(this.stream, {
			...config,
			max_age: nanos(AGED_OUT_AFTER_MS),
			duplicate_window: nanos(AGED_OUT_AFTER_MS),
		});
		await pollUntil(
			"the MaxAge removes every stored message",
			async () => {
				const remaining = await this.remaining();

				return remaining.length === 0;
			},
			10 * AGED_OUT_AFTER_MS,
			systemClock,
		);
		await this.inspector.manager.streams.update(this.stream, {
			...config,
			max_age: 0,
		});
	}

	async storeNext(): Promise<number> {
		await this.publish(STORED + 1);

		return this.storedAt(STORED + 1);
	}
}
