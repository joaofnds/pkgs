import { StoredMsg } from "@nats-io/jetstream";
import { JetStreamInspector } from "./jetstream-inspector";
import { PositionInspector } from "./position-inspector";
import { storedMessages } from "./stored-messages";

export interface SubscriptionTokens {
	readonly topic: string;
	readonly subscription: string;
}

export interface StoredDeadLetter {
	readonly subject: string;
	readonly id: string;
	readonly data: Uint8Array;
}

/** What the server holds for one subscription, under the stream, consumer and subject names flume promises, spelled out here so a changed name fails its tests. */
export class SubscriptionStreams {
	readonly topicPosition: PositionInspector;
	readonly redrivePosition: PositionInspector;
	private readonly parkingStream: string;
	private readonly parkingSubject: string;
	private readonly redriveStream: string;
	private readonly redriveSubject: string;

	constructor(
		private readonly inspector: JetStreamInspector,
		{ topic, subscription }: SubscriptionTokens,
	) {
		const consumer = subscription.replace(".", "__");

		this.parkingStream = `flume__${topic}__park`;
		this.parkingSubject = `flume.p.${topic}.${subscription}`;
		this.redriveStream = `flume__${topic}__redrive`;
		this.redriveSubject = `flume.r.${topic}.${subscription}`;
		this.topicPosition = new PositionInspector(inspector.manager, {
			stream: `flume__${topic}`,
			consumer,
		});
		this.redrivePosition = new PositionInspector(inspector.manager, {
			stream: this.redriveStream,
			consumer,
		});
	}

	async park(...frames: string[]): Promise<string[]> {
		return Array.fromAsync(frames, async (frame) => {
			const { seq } = await this.inspector.client.publish(
				this.parkingSubject,
				frame,
			);
			return String(seq);
		});
	}

	async redrive(frame: string | Uint8Array, msgID?: string): Promise<void> {
		await this.inspector.client.publish(this.redriveSubject, frame, { msgID });
	}

	async parked(): Promise<string[]> {
		const messages = await this.on({
			stream: this.parkingStream,
			subject: this.parkingSubject,
		});
		return messages.map((message) => message.string());
	}

	async redriven(): Promise<string[]> {
		const messages = await this.redrivenMessages();
		return messages.map((message) => message.string());
	}

	redrivenMessages(): Promise<StoredMsg[]> {
		return this.on({
			stream: this.redriveStream,
			subject: this.redriveSubject,
		});
	}

	async deadLetters(): Promise<StoredDeadLetter[]> {
		const messages = await storedMessages(
			this.inspector.manager,
			this.parkingStream,
		);
		return messages.map(({ subject, header, data }) => ({
			subject,
			id: header.get("Nats-Msg-Id"),
			data,
		}));
	}

	private async on({
		stream,
		subject,
	}: {
		readonly stream: string;
		readonly subject: string;
	}): Promise<StoredMsg[]> {
		const messages = await storedMessages(this.inspector.manager, stream);
		return messages.filter((message) => message.subject === subject);
	}
}
