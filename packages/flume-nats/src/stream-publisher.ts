import { Bytes } from "@joaofnds/flume";
import { FlumeInstance } from "@joaofnds/flume/adapter";
import { JetStreamClient, PubAck } from "@nats-io/jetstream";

import { MissingStreams } from "./missing-streams";
import { repeatedWhileInProcess } from "./repeated-while-in-process";
import { maybeNoResponders } from "./request-failures";

export interface StreamMessage {
	readonly stream: string;
	readonly subject: string;
	readonly body: Bytes;
	readonly messageId?: string;
	readonly signals: readonly AbortSignal[];
	readonly lost: (cause: unknown) => Error;
}

export interface PublishingSession {
	readonly client: Pick<JetStreamClient, "publish">;
	readonly manager: {
		readonly streams: { info(stream: string): Promise<unknown> };
	};
	readonly state: { readonly connected: boolean };
}

export class StreamPublisher {
	private readonly missing: MissingStreams;

	constructor(
		private readonly session: () => PublishingSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {
		this.missing = new MissingStreams(
			(stream) => session().manager.streams.info(stream),
			instance.clock,
		);
	}

	async publish({
		stream,
		subject,
		body,
		messageId,
		signals,
		lost,
	}: StreamMessage): Promise<PubAck> {
		const { client, state } = this.session();
		const { clock, random } = this.instance;

		try {
			return await repeatedWhileInProcess(
				(timeout) =>
					client.publish(subject, body, {
						msgID: messageId,
						expect: { streamName: stream },
						timeout,
					}),
				{ clock, random, connection: state, signals },
			);
		} catch (cause) {
			const unanswered = maybeNoResponders(cause);
			if (unanswered === undefined) throw cause;

			if (await this.missing.has(stream)) throw lost(unanswered);

			throw unanswered;
		}
	}
}
