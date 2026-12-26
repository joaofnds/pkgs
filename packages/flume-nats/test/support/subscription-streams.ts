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

/** Built by the code under test, a changed name would fail no test. */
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

	async park(frame: string): Promise<string> {
		const published = await this.inspector.client.publish(
			this.parkingSubject,
			frame,
		);
		return String(published.seq);
	}

	async parkEach(...frames: string[]): Promise<void> {
		for (const frame of frames) await this.park(frame);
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
