import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import {
	consumerName,
	instancePositionName,
	parkingStreamName,
	parkingSubject,
	parkingSubjects,
	subscriptionEntrySubject,
	topicStreamName,
} from "../../src/nats-names";
import { JetStreamInspector } from "./jetstream-inspector";
import { nextOnSubject } from "./next-on-subject";
import { RecordStream } from "./record-stream";
import { storedAtServerMs } from "./stored-at-server-ms";
import { SweptTopic } from "./swept-topic";

const PARKED = 5;

export interface Progress {
	readonly read: number;
	readonly acknowledged: readonly number[];
}

export class SweptSubscription {
	readonly address: SubscriptionAddress;
	readonly consumer: string;
	readonly parkingSubject: string;
	private readonly parkingStream: string;
	private readonly record: RecordStream;

	constructor(
		private readonly inspector: JetStreamInspector,
		private readonly orders: SweptTopic,
		name: string,
	) {
		this.address = new SubscriptionAddress({
			topic: orders.topic,
			namespace: "billing",
			name,
		});
		this.consumer = consumerName(this.address);
		this.parkingStream = parkingStreamName(orders.topic);
		this.parkingSubject = parkingSubject(this.address);
		this.record = new RecordStream(inspector.manager);
	}

	async consume({ read, acknowledged }: Progress): Promise<void> {
		await this.orders.addConsumer(this.consumer);

		if (read === 0) return;

		const consumer = await this.inspector.client.consumers.get(
			topicStreamName(this.address.topic),
			this.consumer,
		);
		const messages = await consumer.fetch({
			max_messages: read,
			expires: 2_000,
		});

		for await (const message of messages) {
			if (acknowledged.includes(message.seq)) await message.ackAck();
		}
	}

	async declare(): Promise<void> {
		await this.inspector.client.publish(
			subscriptionEntrySubject(this.address),
			"declared",
		);
	}

	async allowDirectReads(): Promise<void> {
		await this.inspector.manager.streams.update(this.parkingStream, {
			allow_direct: true,
		});
	}

	async addInstances(...instanceIds: string[]): Promise<void> {
		for (const instanceId of instanceIds) {
			await this.orders.addConsumer(
				instancePositionName({ subscription: this.address, instanceId }),
			);
		}
	}

	async park(count = PARKED): Promise<number[]> {
		await this.inspector.manager.streams.add({
			name: this.parkingStream,
			subjects: [parkingSubjects(this.address.topic)],
		});

		const sequences: number[] = [];

		for (let message = 1; message <= count; message += 1) {
			const published = await this.inspector.client.publish(
				this.parkingSubject,
				`${message}`,
			);

			sequences.push(published.seq);
			await this.record.serverPast(await this.parkedAt(published.seq));
		}

		return sequences;
	}

	parkedAt(sequence: number): Promise<number> {
		return storedAtServerMs(
			this.inspector.manager,
			this.parkingStream,
			sequence,
		);
	}

	async pastLastParked(): Promise<number> {
		const info = await this.inspector.manager.streams.info(this.parkingStream);
		const parkedAtMs = await this.parkedAt(info.state.last_seq);

		return parkedAtMs + 1;
	}

	async stillParked(): Promise<number[]> {
		const sequences: number[] = [];
		for (let from = 1; ; from = (sequences.at(-1) ?? 0) + 1) {
			const message = await this.inspector.manager.streams.getMessage(
				this.parkingStream,
				nextOnSubject(this.parkingSubject, from),
			);
			if (message === null) return sequences;

			sequences.push(message.seq);
		}
	}
}
